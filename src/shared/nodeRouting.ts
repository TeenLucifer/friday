import {
  OWNER_NODE_OFFLINE_CODE,
  USER_GLOBAL_ID,
} from '@shared/sync-contract';

import { getStoredAuthToken } from '@/shared/authToken';
import type { LLMProvider } from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';

export { OWNER_NODE_OFFLINE_CODE, USER_GLOBAL_ID };

export const COORDINATOR_TASK_ID = '_friday';
export const KANBAN_PANEL_ID = 'kanban';

/** Canonical window CustomEvent names bridging `/ws/group` & `/ws` real-time frames across contexts. */
export const FRIDAY_NODES_UPDATED_EVENT = 'friday:nodes-updated';
export const FRIDAY_NODE_UNPAIRED_EVENT = 'friday:node-unpaired';
export const FRIDAY_SYNC_DELTA_EVENT = 'friday:sync-delta';

let currentSelfPeerId = '';

/** Returns the current machine's canonical permanent `peerId` populated by `NodesProvider`. */
export function getCurrentSelfPeerId(): string {
  return currentSelfPeerId;
}

/** Updates the process-wide canonical `selfPeerId` when `GET /api/nodes` or WS bootstrap completes. */
export function setCurrentSelfPeerId(peerId: string | null | undefined): void {
  currentSelfPeerId = typeof peerId === 'string' ? peerId.trim() : '';
}

/** Returns true when `taskId` identifies the global coordinator task (`_friday`). */
export function isCoordinatorTaskId(taskId?: string | null): boolean {
  return typeof taskId === 'string' && taskId.trim() === COORDINATOR_TASK_ID;
}

/** Normalizes any POSIX or Windows file path for case-insensitive equality comparisons. */
export function normalizePathKey(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Normalizes an arbitrary provider string onto the canonical `LLMProvider` union. */
export function toSupportedProvider(
  provider?: string | null,
  fallback: LLMProvider = 'agy',
): LLMProvider {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (
    normalized === 'claude'
    || normalized === 'codex'
    || normalized === 'cursor'
    || normalized === 'opencode'
    || normalized === 'agy'
    || normalized === 'pi'
    || normalized === 'gemini'
  ) {
    return normalized;
  }
  return fallback;
}

export type PlatformBadge = 'MAC' | 'WIN' | 'LINUX' | 'LOCAL' | 'NODE';

/**
 * Formats a node's reported OS platform (`'darwin'`, `'win32'`, `'linux'`) into a
 * compact uppercase pixel badge. When `platform` is unavailable, returns a neutral
 * `'LOCAL'` / `'NODE'` badge instead of assuming a Mac/Windows topology.
 */
export function formatPlatformBadge(
  platform?: string | null,
  fallbackIsRemote = false,
): PlatformBadge {
  const normalized = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  if (normalized === 'darwin' || normalized === 'mac' || normalized === 'macos') {
    return 'MAC';
  }
  if (normalized === 'win32' || normalized === 'win' || normalized === 'windows') {
    return 'WIN';
  }
  if (normalized === 'linux') {
    return 'LINUX';
  }
  return fallbackIsRemote ? 'NODE' : 'LOCAL';
}

/** Formats a node's reported OS platform into Title Case (`'Mac'` / `'Win'` / `'Linux'` / `'Local'` / `'Node'`). */
export function formatPlatformDisplayName(
  platform?: string | null,
  fallbackIsRemote = false,
): 'Mac' | 'Win' | 'Linux' | 'Local' | 'Node' {
  const badge = formatPlatformBadge(platform, fallbackIsRemote);
  if (badge === 'MAC') return 'Mac';
  if (badge === 'WIN') return 'Win';
  if (badge === 'LINUX') return 'Linux';
  if (badge === 'NODE') return 'Node';
  return 'Local';
}

/**
 * Normalizes a peer/node identifier onto its canonical permanent `peerId`.
 * Falls back to `selfPeerId` (or the registered current `selfPeerId`) when omitted/empty.
 */
export function normalizePeerId(
  nodeId?: string | null,
  selfPeerId?: string | null,
): string {
  const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
  if (trimmed) return trimmed;
  const fallbackSelf = typeof selfPeerId === 'string' ? selfPeerId.trim() : '';
  return fallbackSelf || currentSelfPeerId;
}

/**
 * Returns true when `nodeId` refers to the local server (`empty` or equal to `selfPeerId`).
 * Pure canonical `peerId` comparison with zero `'local'`/`'hub'` alias shims.
 */
export function isLocalNode(
  nodeId?: string | null,
  selfPeerId?: string | null,
): boolean {
  const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
  if (!trimmed) return true;
  const resolvedSelf = typeof selfPeerId === 'string' && selfPeerId.trim()
    ? selfPeerId.trim()
    : currentSelfPeerId;
  return Boolean(resolvedSelf) && trimmed === resolvedSelf;
}

/** Returns true when `nodeId` identifies a paired remote peer rather than the local machine. */
export function isRemoteNode(
  nodeId?: string | null,
  selfPeerId?: string | null,
): boolean {
  return !isLocalNode(nodeId, selfPeerId);
}

/** Prefixes a relative `/api/...` path with `/api/nodes/:peerId/proxy` when targeting a remote peer. */
export function withNodeApiPrefix(
  apiPath: string,
  nodeId?: string | null,
  selfPeerId?: string | null,
): string {
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  if (isLocalNode(nodeId, selfPeerId)) {
    return cleanPath;
  }
  const targetPeerId = normalizePeerId(nodeId, selfPeerId);
  return `/api/nodes/${encodeURIComponent(targetPeerId)}/proxy${cleanPath}`;
}

/** Builds the authenticated WebSocket URL for a local `/shell` or remote `/ws/nodes/:peerId/shell` terminal. */
export function buildNodeShellWebSocketUrl(
  nodeId?: string | null,
  options?: {
    selfPeerId?: string | null;
    location?: Pick<Location, 'protocol' | 'host'>;
    token?: string | null;
    isPlatform?: boolean;
  },
): string | null {
  const loc = options?.location ?? window.location;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const pathname = isLocalNode(nodeId, options?.selfPeerId)
    ? '/shell'
    : `/ws/nodes/${encodeURIComponent(normalizePeerId(nodeId, options?.selfPeerId))}/shell`;

  const isPlatformMode = options?.isPlatform ?? IS_PLATFORM;
  if (isPlatformMode) {
    return `${protocol}//${loc.host}${pathname}`;
  }

  const token = options?.token !== undefined ? options.token : getStoredAuthToken();
  if (!token) {
    console.error('No authentication token found for Shell WebSocket connection');
    return null;
  }

  return `${protocol}//${loc.host}${pathname}?token=${encodeURIComponent(token)}`;
}
