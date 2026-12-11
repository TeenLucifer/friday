import {
  lookupAuthoritativeAgentMeta,
  type AgentAvatarIndex,
  type AuthoritativeAgentMeta,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  getCurrentSelfPeerId,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
  USER_GLOBAL_ID,
} from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupMemberNodeStatus,
  GroupMemberRecord,
} from '@/shared/types';

export const ALL_MENTION_ID = 'all';
export const USER_GLOBAL_MENTION_ID = USER_GLOBAL_ID;

export type ParsedStructuredMention =
  | { kind: 'all'; raw: 'all' }
  | { kind: 'user'; raw: typeof USER_GLOBAL_ID }
  | { kind: 'agent'; raw: string; nodeId: string; agentId: string }
  | { kind: 'session'; raw: string; nodeId: string; taskId: string; sessionId: string }
  | { kind: 'task'; raw: string; nodeId: string; taskId: string };

export type ResolveStructuredMentionContext = {
  members?: readonly GroupMemberRecord[];
  participants?: readonly GroupChannelParticipant[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  nodes?: readonly GroupMemberNodeStatus[];
  userDisplayName?: string | null;
  /** Optional sender canonical peerId of the message being rendered; provides fallback node context when resolving peer-scoped mentions. */
  sourceNodeId?: string | null;
};

export type ResolvedStructuredMentionBadge = {
  id: string;
  displayName: string;
  nodeTag: string | null;
  isAll: boolean;
  isUser: boolean;
  isOwner: boolean;
  /** Optional known historical/alias display labels for this mention target (e.g. `'星期五'`, `'all'`, participant label). */
  matchAliases?: readonly string[];
};

export const STRUCTURED_MENTION_TOKEN_REGEX = /@\{([A-Za-z0-9:._-]+)(?:\|([^}\n]+))?\}/g;

const EXPLICIT_PEER_TOKEN_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIRECT_PEER_TOKEN_REGEX = /^(?:node|peer)-[a-z0-9][a-z0-9._-]*$/i;
const MAC_NODE_HINT_REGEX = /mac|darwin|macbook|imac/i;
const WIN_NODE_HINT_REGEX = /(?:^|[^a-z])win(?:dows)?|\b(?:desktop|laptop)-[a-z0-9-]+/i;
const LINUX_NODE_HINT_REGEX = /linux|ubuntu|debian|centos|fedora|arch|wsl/i;
const OWNER_MENTION_PREFIX_CHECK = /^星期五\s*[·-]/;
const OWNER_MENTION_PREFIX_STRIP = /^(?:星期五\s*[·-]\s*)+/;

function formatCoordinatorMentionLabel(rawLabel?: string | null): string {
  const clean = rawLabel?.trim() ?? '';
  if (!clean || clean === '星期五') return '星期五';
  if (OWNER_MENTION_PREFIX_CHECK.test(clean)) {
    const suffix = clean.replace(OWNER_MENTION_PREFIX_STRIP, '').trim();
    if (!suffix || suffix === '星期五') return '星期五';
    return `星期五 · ${suffix}`;
  }
  return `星期五 · ${clean}`;
}

function normalizeStructuredPeerToken(raw: string, requirePrefixedPeer = false): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (requirePrefixedPeer) {
    const selfId = getCurrentSelfPeerId();
    if (trimmed !== selfId && !DIRECT_PEER_TOKEN_REGEX.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  return EXPLICIT_PEER_TOKEN_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Parses a structured mention target ID matching the v3 backend contract:
 * - `all`
 * - `user:global`
 * - `agent:<peerId>:<agentId>`
 * - `session:<peerId>:<taskId>:<sessionId>` or `<peerId>:<taskId>:<sessionId>`
 * - `task:<peerId>:<taskId>` or `<peerId>:<taskId>`
 *
 * Bare display names (e.g. `"星期五"`, `"用户"`, `"task-management"`) return `null`.
 */
export function parseStructuredMentionId(raw: string): ParsedStructuredMention | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('@') || /\s/.test(trimmed)) return null;

  const lower = trimmed.toLowerCase();
  if (lower === ALL_MENTION_ID) {
    return { kind: 'all', raw: ALL_MENTION_ID };
  }
  if (lower === USER_GLOBAL_ID) {
    return { kind: 'user', raw: USER_GLOBAL_ID };
  }

  const parts = trimmed.split(':');
  if (parts.length < 2) return null;

  const head = parts[0].toLowerCase();
  if (head === 'agent') {
    if (parts.length !== 3) return null;
    const nodeId = normalizeStructuredPeerToken(parts[1]);
    const agentId = parts[2].trim();
    if (!nodeId || !agentId) return null;
    return { kind: 'agent', raw: trimmed, nodeId, agentId };
  }

  if (head === 'session') {
    if (parts.length < 4) return null;
    const nodeId = normalizeStructuredPeerToken(parts[1]);
    const taskId = parts[2].trim();
    const sessionId = parts.slice(3).join(':').trim();
    if (!nodeId || !taskId || !sessionId) return null;
    return { kind: 'session', raw: trimmed, nodeId, taskId, sessionId };
  }

  if (head === 'task') {
    if (parts.length !== 3) return null;
    const nodeId = normalizeStructuredPeerToken(parts[1]);
    const taskId = parts[2].trim();
    if (!nodeId || !taskId) return null;
    return { kind: 'task', raw: trimmed, nodeId, taskId };
  }

  const directNodeId = normalizeStructuredPeerToken(parts[0], true);
  if (!directNodeId) return null;

  if (parts.length === 2) {
    const taskId = parts[1].trim();
    if (!taskId) return null;
    return { kind: 'task', raw: trimmed, nodeId: directNodeId, taskId };
  }

  const taskId = parts[1].trim();
  const sessionId = parts.slice(2).join(':').trim();
  if (!taskId || !sessionId) return null;
  return { kind: 'session', raw: trimmed, nodeId: directNodeId, taskId, sessionId };
}

/** Returns true strictly for canonical structured mention IDs (never bare names). */
export function isStructuredMentionId(raw: string): boolean {
  return parseStructuredMentionId(raw) !== null;
}

/** Formats a structured mention ID into its canonical inline body token (`@{agent:<peerId>:friday-high}`), falling back to `@label` if non-structured. */
export function formatStructuredMentionToken(
  mentionId: string,
  fallbackLabel?: string | null,
): string {
  const trimmedId = mentionId.trim();
  if (trimmedId && isStructuredMentionId(trimmedId)) {
    return `@{${trimmedId}}`;
  }
  const cleanLabel = fallbackLabel?.trim() || trimmedId;
  return cleanLabel ? `@${cleanLabel}` : '';
}

/** Returns true when `text` contains at least one valid `@{<structuredId>}` inline mention placeholder. */
export function hasStructuredMentionPlaceholder(text: string | null | undefined): boolean {
  if (!text || !text.includes('@{')) return false;
  STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STRUCTURED_MENTION_TOKEN_REGEX.exec(text)) !== null) {
    if (parseStructuredMentionId(match[1])) {
      STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
      return true;
    }
  }
  STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
  return false;
}

/**
 * Replaces canonical `@{<structuredId>}` inline placeholders in plain-text previews
 * (channel sidebar snippets, draft summaries, toast bodies) with live `@最新权威名`.
 */
export function formatStructuredMentionPreview(
  text: string | null | undefined,
  context: ResolveStructuredMentionContext = {},
): string {
  if (!text || !text.includes('@{')) return text ?? '';
  STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
  return text.replace(
    STRUCTURED_MENTION_TOKEN_REGEX,
    (fullMatch, rawId: string, fallbackLabel?: string) => {
      if (!parseStructuredMentionId(rawId)) return fullMatch;
      const badge = resolveStructuredMentionBadge(rawId, context);
      const label = badge?.displayName?.trim() || fallbackLabel?.trim() || rawId;
      return `@${label}`;
    },
  );
}

/** Matches a structured mention target ID against a live `GroupMemberRecord` (zero regex text guessing). */
export function doesStructuredMentionMatchMember(
  rawMention: string,
  member: GroupMemberRecord,
): boolean {
  const parsed = parseStructuredMentionId(rawMention);
  if (!parsed) return false;
  if (parsed.kind === 'all') return true;
  if (parsed.kind === 'user') return false;

  const memberNodeId = normalizePeerId(member.nodeId);
  if (normalizePeerId(parsed.nodeId) !== memberNodeId) return false;

  const memberTaskId = member.taskId?.trim() || '';
  const memberSessionId = member.sessionId?.trim() || '';
  const memberAgentId = member.agentId?.trim() || '';
  const memberMentionId = member.mentionId?.trim() || '';

  if (memberMentionId && memberMentionId === parsed.raw) {
    return true;
  }

  if (parsed.kind === 'agent') {
    if (memberAgentId && memberAgentId === parsed.agentId) {
      return true;
    }
    const isOwner = member.role === 'owner' || memberTaskId === COORDINATOR_TASK_ID;
    return isOwner && parsed.agentId === COORDINATOR_TASK_ID;
  }

  if (parsed.kind === 'session') {
    if (memberTaskId !== parsed.taskId) return false;
    return Boolean(memberSessionId && memberSessionId === parsed.sessionId);
  }

  return memberTaskId === parsed.taskId;
}

/** Resolves a compact uppercase platform/machine badge (`MAC` / `WIN` / `LINUX` / truncated node label). */
export function resolveNodeMachineBadge(
  nodeId?: string | null,
  nodeName?: string | null,
  nodes: readonly GroupMemberNodeStatus[] = [],
): string | null {
  const normalizedId = normalizePeerId(nodeId);
  const local = isLocalNode(normalizedId);
  const matchedNode = nodes.find((node) => normalizePeerId(node.nodeId) === normalizedId);
  if (matchedNode?.platform) {
    return formatPlatformBadge(matchedNode.platform, !local);
  }

  const rawName = nodeName?.trim() || '';
  const matchedNodeName = matchedNode?.nodeName?.trim() || '';
  const effectiveName = !rawName || rawName === '本机' || rawName === normalizedId
    ? (matchedNodeName || rawName)
    : rawName;

  const probe = `${effectiveName} ${matchedNodeName} ${normalizedId}`;
  if (MAC_NODE_HINT_REGEX.test(probe)) return 'MAC';
  if (WIN_NODE_HINT_REGEX.test(probe)) return 'WIN';
  if (LINUX_NODE_HINT_REGEX.test(probe)) return 'LINUX';

  if (local && typeof navigator !== 'undefined') {
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
    if (/mac|iphone|ipad|ipod/i.test(ua)) return 'MAC';
    if (/(?:^|[^a-z])win/i.test(ua)) return 'WIN';
    if (/linux/i.test(ua)) return 'LINUX';
    return null;
  }

  if (effectiveName && effectiveName !== '本机' && !isLocalNode(effectiveName)) {
    return effectiveName.length > 8 ? `${effectiveName.slice(0, 8)}…` : effectiveName;
  }

  return local ? null : normalizedId.slice(0, 8).toUpperCase();
}

/**
 * Resolves the canonical structured mention ID for a live member or coordinator,
 * preferring backend `mentionId`, then `agent:<nodeId>:<agentId>`, then `memberId` / `session` / `task`.
 */
export function resolvePreferredStructuredMentionId(options: {
  nodeId: string;
  taskId: string;
  agentId?: string | null;
  mentionId?: string | null;
  memberId?: string | null;
  sessionId?: string | null;
  authMeta?: AuthoritativeAgentMeta | null;
}): string {
  const nodeId = normalizePeerId(options.nodeId);
  const explicitMentionId = options.mentionId?.trim();
  if (explicitMentionId && isStructuredMentionId(explicitMentionId)) {
    return explicitMentionId;
  }
  const agentId = options.agentId?.trim() || options.authMeta?.id?.trim() || '';
  if (agentId) {
    return `agent:${nodeId}:${agentId}`;
  }
  const memberId = options.memberId?.trim();
  if (memberId && isStructuredMentionId(memberId)) {
    return memberId;
  }
  const sessionId = options.sessionId?.trim();
  if (sessionId) {
    return `${nodeId}:${options.taskId}:${sessionId}`;
  }
  return `task:${nodeId}:${options.taskId}`;
}

type ParticipantWithAgentMeta = GroupChannelParticipant & {
  agentId?: string | null;
};

const STATIC_USER_MENTION_PLACEHOLDERS = new Set(['我', '你']);

function resolveUserMentionDisplayName(context: ResolveStructuredMentionContext): string {
  const fromContext = context.userDisplayName?.trim();
  if (fromContext && !STATIC_USER_MENTION_PLACEHOLDERS.has(fromContext)) {
    return fromContext;
  }
  const fromParticipant = context.participants?.find((p) => p.kind === 'user')?.label?.trim();
  if (fromParticipant && !STATIC_USER_MENTION_PLACEHOLDERS.has(fromParticipant)) {
    return fromParticipant;
  }
  return '你';
}

/**
 * Resolves a single structured mention ID into a bubble badge payload (`@星期五 · WIN`, `@所有人`, `@黄皮耗子`).
 * Returns `null` for legacy bare names so historical messages render cleanly without duplication.
 */
export function resolveStructuredMentionBadge(
  rawMention: string,
  context: ResolveStructuredMentionContext = {},
): ResolvedStructuredMentionBadge | null {
  const parsed = parseStructuredMentionId(rawMention);
  if (!parsed) return null;

  if (parsed.kind === 'all') {
    return {
      id: ALL_MENTION_ID,
      displayName: '所有人',
      nodeTag: null,
      isAll: true,
      isUser: false,
      isOwner: false,
      matchAliases: ['all', 'ALL'],
    };
  }

  if (parsed.kind === 'user') {
    const userDisplayName = resolveUserMentionDisplayName(context);
    const participantUserLabel = context.participants?.find((p) => p.kind === 'user')?.label?.trim() || '';
    const userAliases = Array.from(
      new Set(
        [participantUserLabel, '我', '你', '老板', '用户']
          .map((item) => item.trim())
          .filter((item) => Boolean(item) && item !== userDisplayName),
      ),
    );
    return {
      id: USER_GLOBAL_ID,
      displayName: userDisplayName,
      nodeTag: null,
      isAll: false,
      isUser: true,
      isOwner: false,
      ...(userAliases.length > 0 ? { matchAliases: userAliases } : {}),
    };
  }

  const members = context.members ?? [];
  const participants = context.participants ?? [];
  const nodes = context.nodes ?? [];
  const agentAvatarIndex = context.agentAvatarIndex;

  const lookupForNode = (targetNodeId: string): {
    authMeta: AuthoritativeAgentMeta | null;
    matchedMember: GroupMemberRecord | undefined;
    matchedParticipant: ParticipantWithAgentMeta | undefined;
  } => {
    if (parsed.kind === 'agent') {
      const nextAuthMeta = lookupAuthoritativeAgentMeta(
        { nodeId: targetNodeId, agentId: parsed.agentId },
        agentAvatarIndex,
      );
      const nextParticipant = participants.find((p) => {
        if (p.kind === 'user') return false;
        const pm = p as ParticipantWithAgentMeta;
        return normalizePeerId(p.nodeId) === targetNodeId
          && (pm.agentId?.trim() === parsed.agentId
            || (parsed.agentId === COORDINATOR_TASK_ID && (p.kind === 'owner' || p.taskId === COORDINATOR_TASK_ID)));
      }) as ParticipantWithAgentMeta | undefined;
      const expectedMentionId = `agent:${targetNodeId}:${parsed.agentId}`;
      const nextMember = members.find((m) =>
        normalizePeerId(m.nodeId) === targetNodeId
        && (m.agentId?.trim() === parsed.agentId
          || m.mentionId?.trim() === expectedMentionId
          || (targetNodeId === parsed.nodeId && m.mentionId?.trim() === parsed.raw)
          || (nextAuthMeta?.sessionId && m.sessionId?.trim() === nextAuthMeta.sessionId)
          || (parsed.agentId === COORDINATOR_TASK_ID && (m.role === 'owner' || m.taskId === COORDINATOR_TASK_ID))),
      );
      return { authMeta: nextAuthMeta, matchedMember: nextMember, matchedParticipant: nextParticipant };
    }
    if (parsed.kind === 'session') {
      const nextAuthMeta = lookupAuthoritativeAgentMeta(
        { nodeId: targetNodeId, taskId: parsed.taskId, sessionId: parsed.sessionId },
        agentAvatarIndex,
      );
      const nextMember = members.find(
        (m) =>
          normalizePeerId(m.nodeId) === targetNodeId
          && m.taskId === parsed.taskId
          && (m.sessionId?.trim() || '') === parsed.sessionId,
      );
      const nextParticipant = participants.find(
        (p) =>
          p.kind !== 'user'
          && normalizePeerId(p.nodeId) === targetNodeId
          && p.taskId === parsed.taskId
          && (p.sessionId?.trim() || '') === parsed.sessionId,
      ) as ParticipantWithAgentMeta | undefined;
      return { authMeta: nextAuthMeta, matchedMember: nextMember, matchedParticipant: nextParticipant };
    }
    const nextAuthMeta = lookupAuthoritativeAgentMeta(
      { nodeId: targetNodeId, taskId: parsed.taskId },
      agentAvatarIndex,
    );
    const nextMember = members.find(
      (m) => normalizePeerId(m.nodeId) === targetNodeId && m.taskId === parsed.taskId,
    );
    const nextParticipant = participants.find(
      (p) =>
        p.kind !== 'user'
        && normalizePeerId(p.nodeId) === targetNodeId
        && p.taskId === parsed.taskId,
    ) as ParticipantWithAgentMeta | undefined;
    return { authMeta: nextAuthMeta, matchedMember: nextMember, matchedParticipant: nextParticipant };
  };

  const effectiveNodeId = normalizePeerId(parsed.nodeId);
  const { authMeta, matchedMember, matchedParticipant } = lookupForNode(effectiveNodeId);

  const isOwner = Boolean(
    (parsed.kind === 'agent' && parsed.agentId === COORDINATOR_TASK_ID)
    || ((parsed.kind === 'session' || parsed.kind === 'task') && parsed.taskId === COORDINATOR_TASK_ID)
    || matchedMember?.role === 'owner'
    || matchedParticipant?.kind === 'owner'
    || authMeta?.role === '总控',
  );

  const authoritativeName = authMeta?.name?.trim() || null;
  const hydratedOwnerLabel =
    isOwner
    && matchedParticipant?.label?.trim()
    && matchedParticipant.label.trim() !== COORDINATOR_TASK_ID
    && matchedParticipant.label.trim() !== '星期五'
      ? matchedParticipant.label.trim()
      : null;

  const displayName =
    authoritativeName
    || hydratedOwnerLabel
    || (isOwner
      ? formatCoordinatorMentionLabel(
          matchedMember?.sessionLabel
          || matchedParticipant?.sessionLabel
          || null,
        )
      : (
          matchedParticipant?.label?.trim()
          || matchedMember?.sessionLabel?.trim()
          || matchedMember?.taskTitle?.trim()
          || matchedParticipant?.taskTitle?.trim()
          || (parsed.kind === 'agent' ? parsed.agentId : parsed.taskId)
        ));

  const rawNodeTag = resolveNodeMachineBadge(
    effectiveNodeId,
    matchedMember?.nodeName || matchedParticipant?.nodeName || authMeta?.nodeName || null,
    nodes,
  );
  const hasMultipleNodes = nodes.length > 1
    || new Set(members.map((m) => normalizePeerId(m.nodeId))).size > 1;
  const shouldShowNodeTag = Boolean(
    rawNodeTag
    && (isRemoteNode(effectiveNodeId) || hasMultipleNodes || isOwner),
  );

  const rawAliasCandidates = [
    matchedParticipant?.label,
    matchedParticipant?.sessionLabel,
    matchedParticipant?.taskTitle && matchedParticipant?.sessionLabel
      ? `${matchedParticipant.taskTitle}-${matchedParticipant.sessionLabel}`
      : null,
    matchedMember?.sessionLabel,
    matchedMember?.taskTitle && matchedMember?.sessionLabel
      ? `${matchedMember.taskTitle}-${matchedMember.sessionLabel}`
      : null,
    matchedMember?.mentionHandle?.replace(/^@/, ''),
    parsed.kind === 'agent' ? parsed.agentId : null,
    parsed.kind === 'task' || parsed.kind === 'session' ? parsed.taskId : null,
    isOwner ? '星期五' : null,
    isOwner && matchedMember?.sessionLabel
      ? formatCoordinatorMentionLabel(matchedMember.sessionLabel)
      : null,
    isOwner && matchedParticipant?.sessionLabel
      ? formatCoordinatorMentionLabel(matchedParticipant.sessionLabel)
      : null,
  ];
  const matchAliases = Array.from(
    new Set(
      rawAliasCandidates
        .map((item) => item?.trim() || '')
        .filter((item) => Boolean(item) && item !== displayName && item !== COORDINATOR_TASK_ID),
    ),
  );

  return {
    id: parsed.raw,
    displayName,
    nodeTag: shouldShowNodeTag ? rawNodeTag : null,
    isAll: false,
    isUser: false,
    isOwner,
    ...(matchAliases.length > 0 ? { matchAliases } : {}),
  };
}

/** Resolves and deduplicates valid structured mention badges for a message's `mentions` array. */
export function resolveStructuredMentionBadges(
  mentions: readonly string[] | null | undefined,
  context: ResolveStructuredMentionContext = {},
): ResolvedStructuredMentionBadge[] {
  if (!Array.isArray(mentions) || mentions.length === 0) return [];
  const badges: ResolvedStructuredMentionBadge[] = [];
  const seen = new Set<string>();
  for (const raw of mentions) {
    const resolved = resolveStructuredMentionBadge(raw, context);
    if (!resolved || seen.has(resolved.id)) continue;
    seen.add(resolved.id);
    badges.push(resolved);
  }
  return badges;
}

export type OfflineNodeStatusSource = {
  id?: string | null;
  nodeId?: string | null;
  name?: string | null;
  displayName?: string | null;
  nodeName?: string | null;
  platform?: string | null;
  isLocal?: boolean;
  status?: 'online' | 'offline' | string;
  reachable?: boolean;
};

/**
 * Collects normalized IDs of remote nodes explicitly known to be offline/unreachable
 * (`status === 'offline'` or `reachable === false`). Local node is never offline;
 * remote nodes without any explicit status entry are left visible so standalone tests stay intact.
 *
 * Anti-flicker rule (v3.0.1): when `workbenchNodes` reports a remote node as `online` (live WS/probe)
 * and `memberNodes` only hit a transient single-RPC `reason === 'timeout'`, NEVER classify it offline.
 */
export function buildOfflineRemoteNodeIdSet(
  memberNodes?: readonly GroupMemberNodeStatus[] | null,
  workbenchNodes?: readonly OfflineNodeStatusSource[] | null,
): Set<string> {
  const offline = new Set<string>();
  const wbOnlineIds = new Set<string>();

  if (Array.isArray(workbenchNodes)) {
    for (const node of workbenchNodes) {
      const nid = normalizePeerId(node.id ?? node.nodeId);
      if (!isRemoteNode(nid) || node.isLocal) continue;
      if (node.status === 'offline' || node.reachable === false) {
        offline.add(nid);
      } else if (node.status === 'online') {
        wbOnlineIds.add(nid);
      }
    }
  }

  if (Array.isArray(memberNodes)) {
    for (const node of memberNodes) {
      const nid = normalizePeerId(node.nodeId);
      if (!isRemoteNode(nid) || node.isLocal) continue;
      if (node.reachable === false) {
        if (node.reason === 'timeout' && wbOnlineIds.has(nid)) {
          continue;
        }
        offline.add(nid);
      }
    }
  }

  return offline;
}

/** Returns true when `nodeId` is a remote node explicitly known to be offline/unreachable. */
export function isRemoteNodeOffline(
  nodeId: string | null | undefined,
  offlineRemoteNodeIds: ReadonlySet<string>,
): boolean {
  if (offlineRemoteNodeIds.size === 0) return false;
  const nid = normalizePeerId(nodeId);
  return isRemoteNode(nid) && offlineRemoteNodeIds.has(nid);
}

/**
 * Merges `/api/group/members` `memberNodes` with live `useNodes()` `workbenchNodes` into a single
 * reachability list so any remote node marked `offline` in either source propagates consistently
 * across members sidebar, `@` mention candidates, and channel sidebar.
 */
export function mergeChatNodeStatuses(
  memberNodes?: readonly GroupMemberNodeStatus[] | null,
  workbenchNodes?: readonly OfflineNodeStatusSource[] | null,
): GroupMemberNodeStatus[] {
  const byId = new Map<string, GroupMemberNodeStatus>();

  if (Array.isArray(memberNodes)) {
    for (const node of memberNodes) {
      const nid = normalizePeerId(node.nodeId);
      byId.set(nid, { ...node, nodeId: nid });
    }
  }

  if (Array.isArray(workbenchNodes)) {
    for (const node of workbenchNodes) {
      const nid = normalizePeerId(node.id ?? node.nodeId);
      const isLocal = Boolean(node.isLocal) || isLocalNode(nid);
      const wbOffline = !isLocal && (node.status === 'offline' || node.reachable === false);
      const wbOnline = !isLocal && !wbOffline && node.status === 'online';
      const existing = byId.get(nid);
      if (existing) {
        const isTransientTimeout = existing.reachable === false && existing.reason === 'timeout';
        byId.set(nid, {
          ...existing,
          nodeName: existing.nodeName?.trim() || node.displayName?.trim() || node.name?.trim() || nid,
          platform: existing.platform ?? node.platform ?? undefined,
          isLocal: existing.isLocal ?? isLocal,
          reachable: isLocal ? true : (wbOffline ? false : (existing.reachable || (isTransientTimeout && wbOnline))),
        });
      } else {
        byId.set(nid, {
          nodeId: nid,
          nodeName: node.displayName?.trim() || node.name?.trim() || (isLocal ? '本机' : nid),
          platform: node.platform ?? undefined,
          isLocal,
          reachable: isLocal ? true : !wbOffline,
        });
      }
    }
  }

  return Array.from(byId.values());
}
