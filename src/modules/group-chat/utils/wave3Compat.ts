import { authenticatedFetch, readApiErrorMessage, readApiJson } from '@/shared/api';
import type { GroupChannelSummary, GroupMessage } from '@/shared/types';

/**
 * Local thin compatibility contract for FRIDAY v3.6.2 Wave 3 Contract E.
 * Exact field names mirror `shared/group-chat-wave3-contract.ts` (owned by Track 1)
 * so parallel tracks compile cleanly with zero merge conflicts.
 */

export type GroupChannelDefaultResponder =
  | 'pm'
  | 'mentions_only'
  | 'all'
  | `agent:${string}:${string}`;

export type GroupMessageDeliveryMode = 'action' | 'status';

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

export type GroupChannelWithWave3 = GroupChannelSummary & {
  defaultResponder?: GroupChannelDefaultResponder | null;
};

export type GroupMessageWithWave3 = GroupMessage & {
  deliveryMode?: GroupMessageDeliveryMode;
};

export type UpdateChannelSettingsResponse = {
  ok: true;
  channelId: string;
  defaultResponder: GroupChannelDefaultResponder | null;
  channel?: GroupChannelWithWave3;
};

export type GetPendingQueueResponse = {
  ok: true;
  channelId: string;
  items: GroupPendingQueueItem[];
};

export type PatchPendingQueueItemResponse = {
  ok: true;
  item: GroupPendingQueueItem;
};

export type DeletePendingQueueItemResponse = {
  ok: true;
  removed: boolean;
  queueId: string;
};

export type SteerPendingQueueItemResponse = {
  ok: true;
  steered: boolean;
  queueId: string;
  items: GroupPendingQueueItem[];
};

/** Canonical group-chat REST mount prefix (`server/index.ts`: `app.use('/api/group', groupChatModule.router)`). */
export const WAVE3_GROUP_API_PREFIX = '/api/group';

const AGENT_RESPONDER_PATTERN = /^agent:[^:\s]+:[^:\s]+$/;

export function isValidDefaultResponder(value: unknown): value is GroupChannelDefaultResponder {
  if (typeof value !== 'string') return false;
  if (value === 'pm' || value === 'mentions_only' || value === 'all') return true;
  return AGENT_RESPONDER_PATTERN.test(value);
}

/** Reads `channel.defaultResponder` safely from any channel summary without mutating shared base types. */
export function readChannelDefaultResponder(
  channel: GroupChannelSummary | null | undefined,
): GroupChannelDefaultResponder | null {
  if (!channel) return null;
  const raw = (channel as GroupChannelWithWave3).defaultResponder;
  return isValidDefaultResponder(raw) ? raw : null;
}

/** Resolves effective default responder policy (`null`/unset falls back to `'pm'` on project groups, `'mentions_only'` otherwise). */
export function resolveEffectiveDefaultResponder(
  channel: GroupChannelSummary | null | undefined,
  isProjectGroup: boolean,
  override?: GroupChannelDefaultResponder | null,
): GroupChannelDefaultResponder {
  if (override !== undefined) {
    if (override !== null && isValidDefaultResponder(override)) {
      return override;
    }
    return isProjectGroup ? 'pm' : 'mentions_only';
  }
  const explicit = readChannelDefaultResponder(channel);
  if (explicit) return explicit;
  return isProjectGroup ? 'pm' : 'mentions_only';
}

/** Reads `message.deliveryMode` safely (`'status'` for sync-only messages, `'action'` otherwise). */
export function readMessageDeliveryMode(
  message: GroupMessage | null | undefined,
): GroupMessageDeliveryMode {
  if (!message) return 'action';
  const raw = (message as GroupMessageWithWave3).deliveryMode;
  return raw === 'status' ? 'status' : 'action';
}

export function formatDefaultResponderLabel(
  responder: GroupChannelDefaultResponder,
  resolveAgentName?: (agentKey: `agent:${string}:${string}`) => string | null,
): string {
  if (responder === 'pm') return 'PM';
  if (responder === 'mentions_only') return '仅@';
  if (responder === 'all') return '全员';
  const resolved = resolveAgentName?.(responder)?.trim();
  if (resolved) return resolved;
  const parts = responder.split(':');
  return parts[2]?.trim() || responder;
}

function normalizeQueueItem(raw: unknown): GroupPendingQueueItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Partial<GroupPendingQueueItem>;
  if (typeof rec.queueId !== 'string' || !rec.queueId.trim()) return null;
  if (typeof rec.channelId !== 'string' || !rec.channelId.trim()) return null;
  const content = typeof rec.content === 'string' ? rec.content : '';
  const preview = typeof rec.preview === 'string' && rec.preview.trim()
    ? rec.preview
    : content.replace(/\s+/g, ' ').trim();
  return {
    queueId: rec.queueId.trim(),
    channelId: rec.channelId.trim(),
    targetKey: typeof rec.targetKey === 'string' ? rec.targetKey : '',
    agentId: typeof rec.agentId === 'string' && rec.agentId.trim() ? rec.agentId.trim() : null,
    agentName: typeof rec.agentName === 'string' && rec.agentName.trim() ? rec.agentName.trim() : null,
    nodeId: typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : null,
    content,
    preview,
    enqueuedAt: typeof rec.enqueuedAt === 'string' ? rec.enqueuedAt : '',
    position: typeof rec.position === 'number' && Number.isFinite(rec.position) ? rec.position : 0,
    canSteer: Boolean(rec.canSteer),
  };
}

function normalizeQueueItems(rawItems: unknown): GroupPendingQueueItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: GroupPendingQueueItem[] = [];
  for (const entry of rawItems) {
    const normalized = normalizeQueueItem(entry);
    if (normalized) items.push(normalized);
  }
  return items.sort((a, b) => a.position - b.position);
}

/** Updates channel default responder via `PATCH /api/group/channels/:channelId/settings`. */
export async function updateChannelDefaultResponder(
  channelId: string,
  defaultResponder: GroupChannelDefaultResponder | null,
): Promise<UpdateChannelSettingsResponse> {
  const url = `${WAVE3_GROUP_API_PREFIX}/channels/${encodeURIComponent(channelId)}/settings`;
  const response = await authenticatedFetch(url, {
    method: 'PATCH',
    body: JSON.stringify({ defaultResponder }),
  });
  const payload = await readApiJson<UpdateChannelSettingsResponse & { error?: unknown }>(response);
  if (!response.ok) {
    throw new Error(readApiErrorMessage(payload) || '更新默认响应者失败');
  }
  return payload;
}

/** Fetches pending busy-queue items via `GET /api/group/channels/:channelId/pending-queue`. */
export async function fetchChannelPendingQueue(
  channelId: string,
  options?: { signal?: AbortSignal },
): Promise<{ items: GroupPendingQueueItem[]; supported: boolean; ok: boolean }> {
  const url = `${WAVE3_GROUP_API_PREFIX}/channels/${encodeURIComponent(channelId)}/pending-queue`;
  try {
    const response = await authenticatedFetch(url, {
      method: 'GET',
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!response) {
      return { items: [], supported: false, ok: false };
    }
    if (response.status === 501) {
      return { items: [], supported: false, ok: false };
    }
    if (response.status === 404) {
      const errBody = await response
        .json()
        .catch(() => null) as { code?: unknown; error?: { code?: unknown } } | null;
      const errCode =
        (typeof errBody?.code === 'string' && errBody.code.trim())
        || (typeof errBody?.error?.code === 'string' && errBody.error.code.trim())
        || '';
      if (errCode === 'CHANNEL_NOT_FOUND') {
        return { items: [], supported: true, ok: true };
      }
      return { items: [], supported: false, ok: false };
    }
    if (!response.ok) {
      return { items: [], supported: true, ok: false };
    }
    const payload = await readApiJson<Partial<GetPendingQueueResponse>>(response);
    return {
      items: normalizeQueueItems(payload?.items),
      supported: true,
      ok: true,
    };
  } catch {
    return { items: [], supported: true, ok: false };
  }
}

/** Edits a queued item's content via `PATCH /api/group/channels/:channelId/pending-queue/:queueId`. */
export async function updatePendingQueueItem(
  channelId: string,
  queueId: string,
  content: string,
): Promise<GroupPendingQueueItem> {
  const url = `${WAVE3_GROUP_API_PREFIX}/channels/${encodeURIComponent(channelId)}/pending-queue/${encodeURIComponent(queueId)}`;
  const response = await authenticatedFetch(url, {
    method: 'PATCH',
    body: JSON.stringify({ content }),
  });
  const payload = await readApiJson<Partial<PatchPendingQueueItemResponse> & { error?: unknown }>(response);
  if (!response.ok) {
    throw new Error(readApiErrorMessage(payload) || '更新待发消息失败');
  }
  const normalized = normalizeQueueItem(payload?.item);
  if (!normalized) {
    throw new Error('服务端返回了无效的待发消息条目');
  }
  return normalized;
}

/** Cancels a queued item via `DELETE /api/group/channels/:channelId/pending-queue/:queueId`. */
export async function deletePendingQueueItem(
  channelId: string,
  queueId: string,
): Promise<DeletePendingQueueItemResponse> {
  const url = `${WAVE3_GROUP_API_PREFIX}/channels/${encodeURIComponent(channelId)}/pending-queue/${encodeURIComponent(queueId)}`;
  const response = await authenticatedFetch(url, {
    method: 'DELETE',
  });
  const payload = await readApiJson<DeletePendingQueueItemResponse & { error?: unknown }>(response);
  if (!response.ok) {
    throw new Error(readApiErrorMessage(payload) || '取消待发消息失败');
  }
  return payload;
}

/** Steers a queued item immediately via `POST /api/group/channels/:channelId/pending-queue/:queueId/steer`. */
export async function steerPendingQueueItem(
  channelId: string,
  queueId: string,
): Promise<SteerPendingQueueItemResponse> {
  const url = `${WAVE3_GROUP_API_PREFIX}/channels/${encodeURIComponent(channelId)}/pending-queue/${encodeURIComponent(queueId)}/steer`;
  const response = await authenticatedFetch(url, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const payload = await readApiJson<SteerPendingQueueItemResponse & { error?: unknown }>(response);
  if (!response.ok) {
    throw new Error(readApiErrorMessage(payload) || '插队引导失败');
  }
  return {
    ok: true,
    steered: Boolean(payload?.steered),
    queueId: typeof payload?.queueId === 'string' ? payload.queueId : queueId,
    items: normalizeQueueItems(payload?.items),
  };
}
