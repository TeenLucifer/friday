import crypto from 'node:crypto';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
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

/** Global read-cursor key for the human operator (`user:global`). */
export const USER_READER_ID = USER_GLOBAL_ID;

/** Canonical participant key for the human operator (`user:global`). */
export const USER_PARTICIPANT_KEY = USER_GLOBAL_ID;

/** Task ID of the pinned coordinator acting as group owner. */
export const OWNER_TASK_ID = '_friday';

/** Default display name for the pinned coordinator. */
export const OWNER_DISPLAY_NAME = '星期五';

/** Default display name for the human operator when no custom `userDisplayName` preference is set. */
export const DEFAULT_USER_DISPLAY_NAME = '我';

const COORDINATOR_ROLE_NAME = '总控';

/**
 * Precisely identifies whether an agent is a node's coordinator (`总控`) across peer nodes.
 */
export function isCoordinatorAgentId(
  agentId: string | null | undefined,
  options?: { role?: string | null; nodeId?: string | null },
): boolean {
  const cleanRole = options?.role?.trim();
  if (cleanRole) {
    return cleanRole === COORDINATOR_ROLE_NAME;
  }
  const cleanId = agentId?.trim() || '';
  if (!cleanId) return false;
  return cleanId === OWNER_TASK_ID;
}

/** Compares two canonical peer IDs symmetrically (exact match, zero `'local'`/`'hub'` aliasing). */
export function isSameParticipantNode(
  nodeA?: string | null,
  nodeB?: string | null,
): boolean {
  const a = (nodeA ?? '').trim();
  const b = (nodeB ?? '').trim();
  return Boolean(a && b && a === b);
}

/** Generates a globally unique, immutable project group channel ID (`project:<uuidv4>`). */
export function createGlobalProjectChannelId(): string {
  return `project:${crypto.randomUUID()}`;
}

/** Returns true when a channel ID belongs to a project-scoped group chat (`project:<uuid>`). */
export function isProjectGroupChannelId(channelId: string | null | undefined): boolean {
  return typeof channelId === 'string' && channelId.trim().startsWith('project:');
}

/** Resolves a project group channel's owning `(projectNodeId, projectId)` metadata. */
export function resolveProjectChannelRef(
  channel: Pick<GroupChannelRecord, 'id' | 'projectNodeId' | 'projectId'> | null | undefined,
): { projectNodeId: string; projectId: string } | null {
  if (!channel) return null;
  const projectId = channel.projectId?.trim() || '';
  const projectNodeId = channel.projectNodeId?.trim() || '';
  if (!projectId || !projectNodeId) return null;
  return { projectNodeId, projectId };
}

/** Builds the canonical participant key for a task (`task:<peerId>:<taskId>`). */
export function buildTaskParticipantKey(peerId: string, taskId: string): string {
  const normalizedPeer = peerId.trim();
  const normalizedTask = taskId.trim();
  return `task:${normalizedPeer}:${normalizedTask}`;
}

/** Builds the canonical participant key for an agent (`agent:<peerId>:<agentId>`). */
export function buildAgentParticipantKey(peerId: string, agentId: string): string {
  return buildCanonicalAgentKey(peerId, agentId);
}

/** Builds the canonical participant key for a specific session (`session:<peerId>:<taskId>:<sessionId>`). */
export function buildSessionParticipantKey(peerId: string, taskId: string, sessionId: string): string {
  const normalizedPeer = peerId.trim();
  const normalizedTask = taskId.trim();
  const normalizedSession = sessionId.trim();
  return `session:${normalizedPeer}:${normalizedTask}:${normalizedSession}`;
}

/** Parses a canonical participant key (`user:global`, `agent:<peerId>:<agentId>`, `task:<peerId>:<taskId>`, or `session:<peerId>:<taskId>:<sessionId>`). */
export function parseParticipantKey(
  rawKey: string,
  options?: { resolveAgentRole?: (peerId: string, agentId: string) => string | null | undefined },
): {
  kind: GroupChannelParticipantKind;
  nodeId: string;
  taskId: string | null;
  sessionId: string | null;
  agentId?: string | null;
} | null {
  const key = rawKey.trim();
  if (key === USER_GLOBAL_ID) {
    return { kind: 'user', nodeId: '', taskId: null, sessionId: null };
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
    return {
      kind,
      nodeId,
      taskId: kind === 'owner' ? OWNER_TASK_ID : agentId,
      sessionId: null,
      agentId,
    };
  }
  if (!key.startsWith('task:')) return null;
  const rest = key.slice('task:'.length);
  const splitIdx = rest.indexOf(':');
  if (splitIdx <= 0 || splitIdx === rest.length - 1) return null;
  const nodeId = rest.slice(0, splitIdx).trim();
  const taskId = rest.slice(splitIdx + 1).trim();
  if (!nodeId || !taskId) return null;
  const kind: GroupChannelParticipantKind = taskId === OWNER_TASK_ID ? 'owner' : 'task';
  return { kind, nodeId, taskId, sessionId: null };
}

/** Builds a perspective-free symmetric canonical DM channel ID (`dm:<min>__<max>`). */
export function buildDmChannelId(keyA: string, keyB: string): string {
  try {
    return buildCanonicalDmChannelId(keyA, keyB);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Invalid DM participants';
    const isSelf = msg.toLowerCase().includes('same');
    throw new AppError(msg, {
      code: isSelf ? 'SELF_DM_NOT_ALLOWED' : 'INVALID_DM_PARTICIPANTS',
      statusCode: 400,
    });
  }
}

/** Parses participant keys embedded inside a canonical DM channel ID (`dm:<keyA>__<keyB>`). */
export function parseDmChannelId(channelId: string): [string, string] | null {
  return parseCanonicalDmChannelId(channelId);
}

/** Extracts `{ nodeId, taskId, sessionId? }` from a `list_group_members` `memberId` (`<peerId>:<taskId>:<sessionId>`). */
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

/** Builds the canonical member ID for a session (`<peerId>:<taskId>:<sessionId>`) or live unbound PTY. */
export function buildGroupMemberId(options: {
  nodeId: string;
  taskId: string;
  sessionId?: string | null;
  ptyKey?: string | null;
}): string {
  const nodeId = options.nodeId.trim();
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
