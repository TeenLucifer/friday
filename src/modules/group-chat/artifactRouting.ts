import { LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { GroupMemberNodeStatus, WorkbenchNodeInfo } from '@/shared/types';

export type ArtifactRoutingNode = {
  id: string;
  isLocal?: boolean;
  status?: string;
  name?: string;
  displayName?: string;
};

export type ArtifactRoutingTask = {
  id: string;
  repos?: string[];
};

export type ArtifactRoutingRepo = {
  name: string;
};

export type ResolvedArtifactTarget = {
  path: string;
  nodeId: string;
};

const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const MAC_USERS_PATH_REGEX = /^\/Users\//;
const WINDOWS_NODE_HINT_REGEX = /\bwin(?:dows)?\b|win/i;

/** Returns true when a file path starts with a Windows drive prefix such as `D:/...` or `C:\...`. */
export function isWindowsDrivePath(filePath: string): boolean {
  return WINDOWS_DRIVE_PATH_REGEX.test(filePath.trim());
}

/** Returns true when a file path starts with the macOS `/Users/` prefix. */
export function isMacUsersPath(filePath: string): boolean {
  return MAC_USERS_PATH_REGEX.test(filePath.trim());
}

/** Merges paired Hub nodes from `useNodes()` with group member node metadata, deduplicated by node ID. */
export function mergeRoutingNodes(
  workbenchNodes: readonly WorkbenchNodeInfo[] = [],
  memberNodes: readonly GroupMemberNodeStatus[] = [],
): ArtifactRoutingNode[] {
  const seen = new Set<string>();
  const merged: ArtifactRoutingNode[] = [];

  for (const node of workbenchNodes) {
    const id = normalizeNodeId(node.id);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({
      id,
      isLocal: node.isLocal || id === LOCAL_NODE_ID,
      status: node.status,
      name: node.name,
      displayName: node.displayName,
    });
  }

  for (const node of memberNodes) {
    const id = normalizeNodeId(node.nodeId);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({
      id,
      isLocal: node.isLocal || id === LOCAL_NODE_ID,
      status: node.reachable ? 'online' : 'offline',
      name: node.nodeName,
      displayName: node.nodeName,
    });
  }

  return merged;
}

/** Picks the best paired remote node for cross-machine Windows artifacts (online + Windows-hinted first). */
export function pickPreferredRemoteNodeId(nodes: readonly ArtifactRoutingNode[]): string | null {
  const remoteNodes = nodes.filter(
    (node) => !node.isLocal && normalizeNodeId(node.id) !== LOCAL_NODE_ID,
  );
  if (remoteNodes.length === 0) return null;

  const isWindowsHinted = (node: ArtifactRoutingNode) =>
    WINDOWS_NODE_HINT_REGEX.test(node.displayName || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.name || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.id);

  const onlineNodes = remoteNodes.filter((node) => node.status === 'online');
  const pool = onlineNodes.length > 0 ? onlineNodes : remoteNodes;
  const preferred = pool.find(isWindowsHinted) ?? pool[0];
  return preferred ? normalizeNodeId(preferred.id) : null;
}

/**
 * Resolves the authoritative node that actually owns `artifactPath`:
 * - macOS `/Users/...` paths always route to `'local'`;
 * - Windows drive paths (`D:/...`, `C:\...`) attached on `'local'` messages auto-route to the paired remote node;
 * - all other paths preserve the message's normalized node ID.
 */
export function resolveArtifactNodeId(
  artifactPath: string,
  messageNodeId: string | null | undefined,
  nodes: readonly ArtifactRoutingNode[],
): string {
  const cleanPath = artifactPath.trim();
  const baseNodeId = normalizeNodeId(messageNodeId);
  if (!cleanPath) return baseNodeId;

  if (isMacUsersPath(cleanPath)) {
    return LOCAL_NODE_ID;
  }

  if (isWindowsDrivePath(cleanPath) && baseNodeId === LOCAL_NODE_ID) {
    return pickPreferredRemoteNodeId(nodes) ?? baseNodeId;
  }

  return baseNodeId;
}

/**
 * Prefixes a repo-relative artifact path (e.g. `src/modules/group-chat/GroupChatSidebar.tsx`) with
 * the owning task's sole bound repository (e.g. `claudecodeui/...`) when the path is neither absolute,
 * home-relative, `tasks/...`, nor already prefixed with a known repository name.
 */
export function resolveRelativeArtifactPath(options: {
  artifactPath: string;
  taskId?: string | null;
  tasks?: readonly ArtifactRoutingTask[];
  availableRepos?: readonly ArtifactRoutingRepo[];
}): string {
  const raw = options.artifactPath.trim();
  if (!raw) return raw;

  const normalized = raw.replace(/\\/g, '/');
  if (
    normalized.startsWith('/')
    || normalized === '~'
    || normalized.startsWith('~/')
    || WINDOWS_DRIVE_PATH_REGEX.test(raw)
  ) {
    return raw;
  }

  const cleaned = normalized.replace(/^\.\//, '');
  if (!cleaned || cleaned === '..' || cleaned.startsWith('../')) {
    return raw;
  }

  const firstSegment = cleaned.split('/')[0]?.toLowerCase() ?? '';
  if (!firstSegment || firstSegment === 'tasks') {
    return raw;
  }

  const matchedTask = options.taskId
    ? (options.tasks ?? []).find((task) => task.id === options.taskId)
    : undefined;
  const taskRepos = (matchedTask?.repos ?? []).map((repo) => repo.trim()).filter(Boolean);

  const knownRepoNames = new Set<string>();
  for (const repo of options.availableRepos ?? []) {
    const name = repo.name.trim().toLowerCase();
    if (name) knownRepoNames.add(name);
  }
  for (const repo of taskRepos) {
    const lower = repo.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (lower) {
      knownRepoNames.add(lower);
      const basename = lower.split('/').pop();
      if (basename) knownRepoNames.add(basename);
    }
  }

  if (knownRepoNames.has(firstSegment)) {
    return raw;
  }

  if (taskRepos.length === 1) {
    const repoPrefix = taskRepos[0].replace(/\\/g, '/').replace(/\/+$/, '');
    if (repoPrefix) {
      return `${repoPrefix}/${cleaned}`;
    }
  }

  return raw;
}

/** Resolves both the owning node ID and workbench-relative/absolute path for a chat message artifact. */
export function resolveMessageArtifactTarget(options: {
  artifactPath: string;
  messageNodeId?: string | null;
  taskId?: string | null;
  nodes: readonly ArtifactRoutingNode[];
  getNodeTasksAndRepos?: (nodeId: string) => {
    tasks?: readonly ArtifactRoutingTask[];
    availableRepos?: readonly ArtifactRoutingRepo[];
  };
}): ResolvedArtifactTarget {
  const targetNodeId = resolveArtifactNodeId(
    options.artifactPath,
    options.messageNodeId,
    options.nodes,
  );
  const context = options.getNodeTasksAndRepos?.(targetNodeId);
  const resolvedPath = resolveRelativeArtifactPath({
    artifactPath: options.artifactPath,
    taskId: options.taskId,
    tasks: context?.tasks,
    availableRepos: context?.availableRepos,
  });
  return {
    path: resolvedPath,
    nodeId: targetNodeId,
  };
}
