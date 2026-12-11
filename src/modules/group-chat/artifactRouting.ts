import { getCurrentSelfPeerId, isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type { GroupMemberNodeStatus, WorkbenchNodeInfo } from '@/shared/types';

export type ArtifactRoutingNode = {
  id: string;
  isLocal?: boolean;
  status?: string;
  platform?: string;
  name?: string;
  displayName?: string;
  hostname?: string;
  machineName?: string;
  remoteHostname?: string;
};

export type ResolveArtifactNodeOptions = {
  localWorkbenchRoot?: string | null;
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
const POSIX_HOME_PATH_REGEX = /^\/(?:Users|home)\//;
const WINDOWS_NODE_HINT_REGEX = /(?:^|[^a-z])win(?:dows)?|\b(?:desktop|laptop)-[a-z0-9-]+/i;
const MAC_NODE_HINT_REGEX = /(?:^|[^a-z])(?:mac(?:book|os)?|darwin|imac|mbp|mba)(?:$|[^a-z])/i;
const LINUX_NODE_HINT_REGEX = /(?:^|[^a-z])(?:linux|ubuntu|debian|fedora|centos|arch)(?:$|[^a-z])/i;

/** Returns true when a node's metadata indicates a Windows host (preferring authoritative `platform`). */
export function isWindowsRoutingNode(node: ArtifactRoutingNode | null | undefined): boolean {
  if (!node) return false;
  const normalizedPlatform = node.platform?.trim().toLowerCase();
  if (normalizedPlatform) {
    return normalizedPlatform === 'win32' || normalizedPlatform === 'win' || normalizedPlatform === 'windows';
  }
  return (
    WINDOWS_NODE_HINT_REGEX.test(node.displayName || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.name || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.hostname || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.machineName || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.remoteHostname || '')
    || WINDOWS_NODE_HINT_REGEX.test(node.id)
  );
}

/** Returns true when a node's metadata indicates a macOS host (preferring authoritative `platform`). */
function isMacRoutingNode(node: ArtifactRoutingNode | null | undefined): boolean {
  if (!node) return false;
  const normalizedPlatform = node.platform?.trim().toLowerCase();
  if (normalizedPlatform) {
    return normalizedPlatform === 'darwin' || normalizedPlatform === 'mac' || normalizedPlatform === 'macos';
  }
  return (
    MAC_NODE_HINT_REGEX.test(node.displayName || '')
    || MAC_NODE_HINT_REGEX.test(node.name || '')
    || MAC_NODE_HINT_REGEX.test(node.hostname || '')
    || MAC_NODE_HINT_REGEX.test(node.machineName || '')
    || MAC_NODE_HINT_REGEX.test(node.remoteHostname || '')
    || MAC_NODE_HINT_REGEX.test(node.id)
  );
}

/** Returns true when a node's metadata indicates a Linux host (preferring authoritative `platform`). */
function isLinuxRoutingNode(node: ArtifactRoutingNode | null | undefined): boolean {
  if (!node) return false;
  const normalizedPlatform = node.platform?.trim().toLowerCase();
  if (normalizedPlatform) {
    return normalizedPlatform === 'linux';
  }
  return (
    LINUX_NODE_HINT_REGEX.test(node.displayName || '')
    || LINUX_NODE_HINT_REGEX.test(node.name || '')
    || LINUX_NODE_HINT_REGEX.test(node.hostname || '')
    || LINUX_NODE_HINT_REGEX.test(node.machineName || '')
    || LINUX_NODE_HINT_REGEX.test(node.remoteHostname || '')
    || LINUX_NODE_HINT_REGEX.test(node.id)
  );
}

/** Detects whether the current local host is running Windows. */
export function isLocalNodeWindows(
  nodes: readonly ArtifactRoutingNode[],
  localWorkbenchRoot?: string | null,
): boolean {
  const trimmedRoot = localWorkbenchRoot?.trim();
  if (trimmedRoot) {
    if (isWindowsDrivePath(trimmedRoot)) return true;
    if (trimmedRoot.startsWith('/')) return false;
  }
  const localNode = nodes.find(
    (node) => node.isLocal || isLocalNode(node.id),
  );
  return isWindowsRoutingNode(localNode);
}

/** Returns true when a file path starts with a Windows drive prefix such as `D:/...` or `C:\...`. */
export function isWindowsDrivePath(filePath: string): boolean {
  return WINDOWS_DRIVE_PATH_REGEX.test(filePath.trim());
}

/** Returns true when a file path starts with a POSIX home prefix (`/Users/` on macOS or `/home/` on Linux). */
export function isPosixHomePath(filePath: string): boolean {
  return POSIX_HOME_PATH_REGEX.test(filePath.trim());
}

/** Alias retained for callers checking macOS/POSIX `/Users/` or `/home/` home paths. */
export function isMacUsersPath(filePath: string): boolean {
  return isPosixHomePath(filePath);
}

/** Merges paired Hub nodes from `useNodes()` with group member node metadata, deduplicated by node ID. */
export function mergeRoutingNodes(
  workbenchNodes: readonly WorkbenchNodeInfo[] = [],
  memberNodes: readonly GroupMemberNodeStatus[] = [],
): ArtifactRoutingNode[] {
  const seen = new Set<string>();
  const merged: ArtifactRoutingNode[] = [];

  for (const node of workbenchNodes) {
    const id = normalizePeerId(node.id);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({
      id,
      isLocal: node.isLocal || isLocalNode(id),
      status: node.status,
      platform: node.platform,
      name: node.name,
      displayName: node.displayName,
      hostname: node.hostname,
      machineName: node.machineName,
      remoteHostname: node.remoteHostname,
    });
  }

  for (const node of memberNodes) {
    const id = normalizePeerId(node.nodeId);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({
      id,
      isLocal: node.isLocal || isLocalNode(id),
      status: node.reachable ? 'online' : 'offline',
      platform: node.platform,
      name: node.nodeName,
      displayName: node.nodeName,
    });
  }

  return merged;
}

/** Picks the unique paired remote Windows node for cross-machine Windows artifacts; returns null when multiple Windows remotes are ambiguous. */
export function pickPreferredRemoteNodeId(nodes: readonly ArtifactRoutingNode[]): string | null {
  const remoteNodes = nodes.filter(
    (node) => !node.isLocal && !isLocalNode(node.id),
  );
  if (remoteNodes.length === 0) return null;

  const onlineNodes = remoteNodes.filter((node) => node.status === 'online');
  const pool = onlineNodes.length > 0 ? onlineNodes : remoteNodes;
  const windowsCandidates = pool.filter(isWindowsRoutingNode);
  if (windowsCandidates.length === 1) {
    return normalizePeerId(windowsCandidates[0].id);
  }
  if (windowsCandidates.length > 1) {
    return null;
  }
  return pool.length === 1 ? normalizePeerId(pool[0].id) : null;
}

/** Picks the unique paired non-Windows remote node for cross-machine POSIX artifacts (`/Users/` or `/home/`). */
export function pickPreferredNonWindowsRemoteNodeId(
  nodes: readonly ArtifactRoutingNode[],
  artifactPath?: string,
): string | null {
  const remoteNonWindows = nodes.filter(
    (node) =>
      !node.isLocal
      && !isLocalNode(node.id)
      && !isWindowsRoutingNode(node),
  );
  if (remoteNonWindows.length === 0) return null;

  const onlineNodes = remoteNonWindows.filter((node) => node.status === 'online');
  const pool = onlineNodes.length > 0 ? onlineNodes : remoteNonWindows;
  const trimmedPath = artifactPath?.trim() ?? '';
  if (trimmedPath.startsWith('/home/')) {
    const linuxCandidates = pool.filter(isLinuxRoutingNode);
    if (linuxCandidates.length === 1) return normalizePeerId(linuxCandidates[0].id);
    if (linuxCandidates.length > 1) return null;
  } else {
    const macCandidates = pool.filter(isMacRoutingNode);
    if (macCandidates.length === 1) return normalizePeerId(macCandidates[0].id);
    if (macCandidates.length > 1) return null;
  }
  return pool.length === 1 ? normalizePeerId(pool[0].id) : null;
}

/**
 * Resolves the authoritative node that actually owns `artifactPath` symmetrically across Mac ↔ Windows:
 * - macOS `/Users/...` paths:
 *   - if `baseNodeId` is a remote non-Windows node, preserve `baseNodeId`;
 *   - if the local client is macOS, route to the local canonical `selfPeerId`;
 *   - if the local client is Windows, route to the paired non-Windows remote node (or keep `baseNodeId`).
 * - Windows drive paths (`D:/...`, `C:\...`):
 *   - if `baseNodeId` is a remote Windows node (or unknown remote), preserve `baseNodeId`;
 *   - if the local client is Windows, route to the local canonical `selfPeerId`;
 *   - if the local client is macOS, route to the paired Windows remote node (or keep `baseNodeId`).
 * - all other paths preserve the message's normalized node ID.
 */
export function resolveArtifactNodeId(
  artifactPath: string,
  messageNodeId: string | null | undefined,
  nodes: readonly ArtifactRoutingNode[],
  options?: ResolveArtifactNodeOptions,
): string {
  const cleanPath = artifactPath.trim();
  const selfPeerId = getCurrentSelfPeerId();
  const baseNodeId = normalizePeerId(messageNodeId, selfPeerId);
  if (!cleanPath) return baseNodeId;

  const localIsWindows = isLocalNodeWindows(nodes, options?.localWorkbenchRoot);
  const localPeerId =
    nodes.find((node) => node.isLocal || isLocalNode(node.id, selfPeerId))?.id
    ?? selfPeerId;
  const baseNode = nodes.find((node) => normalizePeerId(node.id, selfPeerId) === baseNodeId);
  const baseIsLocal = isLocalNode(baseNodeId, selfPeerId) || Boolean(baseNode?.isLocal);

  if (isPosixHomePath(cleanPath)) {
    if (!baseIsLocal) {
      if (!isWindowsRoutingNode(baseNode)) {
        return baseNodeId;
      }
      if (!localIsWindows) {
        return normalizePeerId(localPeerId, selfPeerId);
      }
      return pickPreferredNonWindowsRemoteNodeId(nodes, cleanPath) ?? baseNodeId;
    }
    if (!localIsWindows) {
      return normalizePeerId(localPeerId, selfPeerId);
    }
    return pickPreferredNonWindowsRemoteNodeId(nodes, cleanPath) ?? baseNodeId;
  }

  if (isWindowsDrivePath(cleanPath)) {
    if (!baseIsLocal) {
      if (baseNode && !isWindowsRoutingNode(baseNode)) {
        if (localIsWindows) {
          return normalizePeerId(localPeerId, selfPeerId);
        }
        return pickPreferredRemoteNodeId(nodes) ?? baseNodeId;
      }
      return baseNodeId;
    }
    if (localIsWindows) {
      return normalizePeerId(localPeerId, selfPeerId);
    }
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
  localWorkbenchRoot?: string | null;
  getNodeTasksAndRepos?: (nodeId: string) => {
    tasks?: readonly ArtifactRoutingTask[];
    availableRepos?: readonly ArtifactRoutingRepo[];
  };
}): ResolvedArtifactTarget {
  const targetNodeId = resolveArtifactNodeId(
    options.artifactPath,
    options.messageNodeId,
    options.nodes,
    { localWorkbenchRoot: options.localWorkbenchRoot },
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
