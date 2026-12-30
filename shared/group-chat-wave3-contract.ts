/**
 * FRIDAY v3.6.2 Wave 3 Contract E:
 * - Channel default responder policy (`defaultResponder`)
 * - Message intent-layered wakeup (`deliveryMode: 'action' | 'status'`)
 * - Channel-scoped busy pending-queue inspection & manipulation (`GET / PATCH / DELETE / steer`)
 *
 * Pure dependency-free TypeScript so both Node (`server/`) and browser bundles (`src/`)
 * can consume identical types and validators without pulling in `node:*` built-ins.
 */

export type GroupChannelDefaultResponder =
  | 'pm'
  | 'mentions_only'
  | 'all'
  | `agent:${string}:${string}`;

export type GroupMessageDeliveryMode = 'action' | 'status';

export const DEFAULT_GROUP_MESSAGE_DELIVERY_MODE: GroupMessageDeliveryMode = 'action';

export type GroupPendingQueueItem = {
  queueId: string;
  channelId: string;
  targetKey: string;
  agentId: string | null;
  agentName: string | null;
  nodeId: string | null;
  content: string;
  preview: string;
  enqueuedAt: string;
  position: number;
  canSteer: boolean;
};

export type UpdateGroupChannelSettingsRequest = {
  defaultResponder: GroupChannelDefaultResponder | null;
};

export type UpdateGroupChannelSettingsResponse<TChannel = Record<string, unknown>> = {
  ok: true;
  channelId: string;
  defaultResponder: GroupChannelDefaultResponder | null;
  channel: TChannel;
};

export type GroupPendingQueueListResponse = {
  ok: true;
  channelId: string;
  items: GroupPendingQueueItem[];
};

export type UpdateGroupPendingQueueItemRequest = {
  content: string;
};

export type UpdateGroupPendingQueueItemResponse = {
  ok: true;
  item: GroupPendingQueueItem;
};

export type DeleteGroupPendingQueueItemResponse = {
  ok: true;
  removed: boolean;
  queueId: string;
};

export type SteerGroupPendingQueueItemResponse = {
  ok: true;
  steered: boolean;
  queueId: string;
  items: GroupPendingQueueItem[];
};

const RESERVED_LEGACY_PEER_ALIASES = new Set(['local', 'hub']);

/**
 * Validates and parses a canonical `agent:<peerId>:<agentId>` default responder target.
 * Rejects empty tokens, whitespace, extra colons, and deprecated `'local'`/`'hub'` aliases.
 */
export function parseDefaultResponderAgentTarget(
  value: string,
): { peerId: string; agentId: string } | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('agent:')) return null;
  const rest = trimmed.slice('agent:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const peerId = rest.slice(0, sep).trim();
  const agentId = rest.slice(sep + 1).trim();
  if (!peerId || !agentId || agentId.includes(':')) return null;
  if (/\s/.test(peerId) || /\s/.test(agentId)) return null;
  if (RESERVED_LEGACY_PEER_ALIASES.has(peerId.toLowerCase())) return null;
  return { peerId, agentId };
}

/** Returns true when `value` is a valid `GroupChannelDefaultResponder` policy string. */
export function isValidGroupChannelDefaultResponder(
  value: unknown,
): value is GroupChannelDefaultResponder {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === 'pm' || trimmed === 'mentions_only' || trimmed === 'all') {
    return true;
  }
  return parseDefaultResponderAgentTarget(trimmed) !== null;
}

/**
 * Normalizes a channel `defaultResponder` input:
 * - `null` or empty string -> `null` (reset to channel-kind default)
 * - valid policy string -> canonical trimmed `GroupChannelDefaultResponder`
 * - any other value -> `undefined` (invalid)
 */
export function normalizeGroupChannelDefaultResponder(
  value: unknown,
): GroupChannelDefaultResponder | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === 'pm' || trimmed === 'mentions_only' || trimmed === 'all') {
    return trimmed;
  }
  const parsed = parseDefaultResponderAgentTarget(trimmed);
  if (!parsed) return undefined;
  return `agent:${parsed.peerId}:${parsed.agentId}`;
}

/**
 * Normalizes a `deliveryMode` input strictly:
 * - `undefined` / `null` / empty -> `'action'` (default)
 * - `'action'` | `'status'` -> canonical value
 * - any other value -> `undefined` (invalid)
 */
export function parseGroupMessageDeliveryMode(
  value: unknown,
): GroupMessageDeliveryMode | undefined {
  if (value === undefined || value === null) return DEFAULT_GROUP_MESSAGE_DELIVERY_MODE;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === 'action') return 'action';
  if (trimmed === 'status') return 'status';
  return undefined;
}
