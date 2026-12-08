import { getStoredAuthToken } from '@/shared/authToken';
import type { LLMProvider } from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';

export const LOCAL_NODE_ID = 'local';
export const HUB_NODE_ID = 'hub';
export const COORDINATOR_TASK_ID = '_friday';
export const KANBAN_PANEL_ID = 'kanban';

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

/** Normalizes any empty or missing node identifier to `'local'`. */
export function normalizeNodeId(nodeId?: string | null): string {
  if (typeof nodeId !== 'string') return LOCAL_NODE_ID;
  const trimmed = nodeId.trim();
  return trimmed || LOCAL_NODE_ID;
}

/** Returns true when `nodeId` refers to a remote Hub-proxied node rather than the local server. */
export function isRemoteNodeId(nodeId?: string | null): boolean {
  return normalizeNodeId(nodeId) !== LOCAL_NODE_ID;
}

/**
 * Translates a Hub-perspective `entityNodeId` into the perspective of `targetNodeId`
 * before sending a proxied request to that target node:
 * - Same machine (`entityNodeId === targetNodeId`) -> `'local'`
 * - Hub machine (`'local'` / empty) targeting a remote node -> `'hub'`
 * - Any other remote node ID -> unchanged
 */
export function toTargetNodePerspective(
  entityNodeId: string | null | undefined,
  targetNodeId?: string | null,
): string {
  const normalizedTarget = normalizeNodeId(targetNodeId);
  const normalizedEntity = normalizeNodeId(entityNodeId);
  if (!isRemoteNodeId(normalizedTarget)) {
    return normalizedEntity.toLowerCase() === HUB_NODE_ID ? LOCAL_NODE_ID : normalizedEntity;
  }
  if (normalizedEntity === normalizedTarget) {
    return LOCAL_NODE_ID;
  }
  if (normalizedEntity === LOCAL_NODE_ID) {
    return HUB_NODE_ID;
  }
  return normalizedEntity;
}

/**
 * Translates a response's `entityNodeId` received from `sourceNodeId` back into
 * the Hub's global perspective:
 * - Empty or `'local'` returned by a remote node -> `sourceNodeId`
 * - `'hub'` returned by a remote node -> `'local'`
 * - Any other node ID -> unchanged
 */
export function fromTargetNodePerspective(
  entityNodeId: string | null | undefined,
  sourceNodeId?: string | null,
): string {
  const normalizedSource = normalizeNodeId(sourceNodeId);
  const normalizedEntity = normalizeNodeId(entityNodeId);
  if (!isRemoteNodeId(normalizedSource)) {
    return normalizedEntity.toLowerCase() === HUB_NODE_ID ? LOCAL_NODE_ID : normalizedEntity;
  }
  if (normalizedEntity === LOCAL_NODE_ID) {
    return normalizedSource;
  }
  if (normalizedEntity.toLowerCase() === HUB_NODE_ID) {
    return LOCAL_NODE_ID;
  }
  return normalizedEntity;
}

/** Prefixes a relative `/api/...` path with `/api/nodes/:nodeId/proxy` when targeting a remote node. */
export function withNodeApiPrefix(apiPath: string, nodeId?: string | null): string {
  const normalized = normalizeNodeId(nodeId);
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  if (normalized === LOCAL_NODE_ID) {
    return cleanPath;
  }
  return `/api/nodes/${encodeURIComponent(normalized)}/proxy${cleanPath}`;
}

/** Builds the authenticated WebSocket URL for a local `/shell` or remote `/ws/nodes/:nodeId/shell` terminal. */
export function buildNodeShellWebSocketUrl(
  nodeId?: string | null,
  options?: {
    location?: Pick<Location, 'protocol' | 'host'>;
    token?: string | null;
    isPlatform?: boolean;
  },
): string | null {
  const loc = options?.location ?? window.location;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const normalized = normalizeNodeId(nodeId);
  const pathname = normalized === LOCAL_NODE_ID
    ? '/shell'
    : `/ws/nodes/${encodeURIComponent(normalized)}/shell`;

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
