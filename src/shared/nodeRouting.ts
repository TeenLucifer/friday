import { getStoredAuthToken } from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';

export const LOCAL_NODE_ID = 'local';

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
