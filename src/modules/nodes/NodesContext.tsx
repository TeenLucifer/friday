import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api, readApiJson } from '@/shared/api';
import {
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_NODES_UPDATED_EVENT,
  isLocalNode,
  normalizePeerId,
  setCurrentSelfPeerId,
} from '@/shared/nodeRouting';
import type {
  WorkbenchNodeInfo,
  WorkbenchNodeProbeResult,
  WorkbenchNodeSelfPairingInfo,
  WorkbenchNodesListPayload,
} from '@/shared/types';

export const ACTIVE_NODE_STORAGE_KEY_V3 = 'friday.v3.active-node-id';
const VISIBILITY_REFRESH_THROTTLE_MS = 5_000;

export type NodesUpdatedEventDetail = {
  nodeId?: string;
  peerId?: string;
  status?: 'online' | 'offline';
  unpaired?: boolean;
};

export function isNodeOnline(
  node: Pick<WorkbenchNodeInfo, 'id' | 'isLocal' | 'status'> | null | undefined,
): boolean {
  if (!node) return false;
  return Boolean(node.isLocal || node.status === 'online');
}

export type MirroredNodeInput = {
  id: string;
  displayName?: string;
  platform?: string;
  status?: 'online' | 'offline';
};

export type NodesContextValue = {
  /** Permanent canonical peerId of the local machine (`selfPeerId` from `GET /api/nodes`). */
  selfPeerId: string;
  nodes: WorkbenchNodeInfo[];
  /** Synced 2-hop / third-party nodes discovered from replicated tasks or agents (not directly paired in `nodes.json`). */
  mirroredNodes?: WorkbenchNodeInfo[];
  registerMirroredNodes?: (entries: readonly MirroredNodeInput[]) => void;
  onlineNodes: WorkbenchNodeInfo[];
  activeNodeId: string;
  activeNode: WorkbenchNodeInfo | null;
  setActiveNodeId: (nodeId: string) => void;
  isLoading: boolean;
  isLocalNodeId: (nodeId?: string | null) => boolean;
  isNodeOffline: (nodeId?: string | null) => boolean;
  refreshNodes: () => Promise<WorkbenchNodeInfo[]>;
  getSelfPairingInfo: () => Promise<WorkbenchNodeSelfPairingInfo>;
  createNode: (input: { name?: string; url: string; token: string; insecureTls?: boolean }) => Promise<WorkbenchNodeInfo>;
  updateNode: (
    nodeId: string,
    patch: { name?: string; url?: string; token?: string; insecureTls?: boolean },
  ) => Promise<WorkbenchNodeInfo>;
  deleteNode: (nodeId: string) => Promise<void>;
  testNode: (input: { url: string; token?: string; nodeId?: string; insecureTls?: boolean }) => Promise<WorkbenchNodeProbeResult>;
  getNodeLabel: (nodeId?: string | null) => string;
  getNodePlatform: (nodeId?: string | null) => string | undefined;
};

const NodesContext = createContext<NodesContextValue | null>(null);

function readStoredActiveNodeId(): string {
  try {
    return (localStorage.getItem(ACTIVE_NODE_STORAGE_KEY_V3) ?? '').trim();
  } catch {
    return '';
  }
}

function writeStoredActiveNodeId(nodeId: string): void {
  try {
    if (nodeId.trim()) {
      localStorage.setItem(ACTIVE_NODE_STORAGE_KEY_V3, nodeId.trim());
    } else {
      localStorage.removeItem(ACTIVE_NODE_STORAGE_KEY_V3);
    }
  } catch {
    // Selection still works in memory when storage is unavailable.
  }
}

function areNodeListsEqual(left: WorkbenchNodeInfo[], right: WorkbenchNodeInfo[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a.id !== b.id
      || a.peerId !== b.peerId
      || a.name !== b.name
      || a.displayName !== b.displayName
      || a.machineName !== b.machineName
      || a.remoteHostname !== b.remoteHostname
      || a.url !== b.url
      || a.insecureTls !== b.insecureTls
      || a.hasToken !== b.hasToken
      || a.status !== b.status
      || a.isLocal !== b.isLocal
      || a.hostname !== b.hostname
      || a.platform !== b.platform
      || a.createdAt !== b.createdAt
      || a.updatedAt !== b.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

/** Provides canonical `peerId`-keyed node inventory, 0ms WS offline transitions, active machine switching, and pairing CRUD. */
export function NodesProvider({ children }: { children: ReactNode }) {
  const [selfPeerId, setSelfPeerId] = useState<string>('');
  const [nodes, setNodes] = useState<WorkbenchNodeInfo[]>([]);
  const [mirroredNodesRaw, setMirroredNodesRaw] = useState<WorkbenchNodeInfo[]>([]);
  const [activeNodeId, setActiveNodeIdState] = useState<string>(readStoredActiveNodeId);
  const [isLoading, setIsLoading] = useState(true);

  const selfPeerIdRef = useRef(selfPeerId);
  const activeNodeIdRef = useRef(activeNodeId);
  const mirroredNodesRef = useRef<WorkbenchNodeInfo[]>(mirroredNodesRaw);
  const lastRefreshAtRef = useRef(0);

  useEffect(() => {
    mirroredNodesRef.current = mirroredNodesRaw;
  }, [mirroredNodesRaw]);

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  const setActiveNodeId = useCallback((nodeId: string) => {
    const normalized = normalizePeerId(nodeId, selfPeerIdRef.current);
    activeNodeIdRef.current = normalized;
    setActiveNodeIdState(normalized);
    writeStoredActiveNodeId(normalized);
  }, []);

  const refreshNodes = useCallback(async (): Promise<WorkbenchNodeInfo[]> => {
    lastRefreshAtRef.current = Date.now();
    try {
      const data = await readApiJson<WorkbenchNodesListPayload>(await api.nodes.list());
      const nextNodes = Array.isArray(data.nodes) ? data.nodes : [];
      const localNode = nextNodes.find((node) => node.isLocal) ?? null;
      const resolvedSelfPeerId = (data.selfPeerId ?? localNode?.peerId ?? localNode?.id ?? '').trim();

      if (resolvedSelfPeerId) {
        selfPeerIdRef.current = resolvedSelfPeerId;
        setCurrentSelfPeerId(resolvedSelfPeerId);
        setSelfPeerId((prev) => (prev === resolvedSelfPeerId ? prev : resolvedSelfPeerId));
      }

      setNodes((previous) => (areNodeListsEqual(previous, nextNodes) ? previous : nextNodes));

      const current = activeNodeIdRef.current.trim();
      const matched = current
        ? nextNodes.find((node) => node.id === current)
          ?? mirroredNodesRef.current.find((node) => node.id === current)
        : undefined;
      if (!matched && resolvedSelfPeerId) {
        activeNodeIdRef.current = resolvedSelfPeerId;
        setActiveNodeIdState(resolvedSelfPeerId);
        writeStoredActiveNodeId(resolvedSelfPeerId);
      }
      return nextNodes;
    } catch {
      return [];
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshNodes();
  }, [refreshNodes]);

  const hasRemoteNodes = useMemo(() => nodes.some((node) => !node.isLocal), [nodes]);

  // Periodically refresh remote node status when the page is visible.
  useEffect(() => {
    if (!hasRemoteNodes) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshNodes();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasRemoteNodes, refreshNodes]);

  // Apply 0ms status transitions from `nodes_updated` frames and re-probe on foreground/reconnect.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;

    const handleVisibilityChange = () => {
      if (document.hidden) return;
      if (Date.now() - lastRefreshAtRef.current < VISIBILITY_REFRESH_THROTTLE_MS) return;
      void refreshNodes();
    };
    const handleOnline = () => {
      void refreshNodes();
    };
    const handleNodesUpdated = (event: Event) => {
      const detail = (event as CustomEvent<NodesUpdatedEventDetail | undefined>).detail;
      const targetPeerId = (detail?.nodeId ?? detail?.peerId ?? '').trim();
      const nextStatus = detail?.status;

      if (targetPeerId && (nextStatus === 'online' || nextStatus === 'offline') && !detail?.unpaired) {
        let found = false;
        setNodes((previous) => {
          const next = previous.map((node) => {
            if (node.id !== targetPeerId && node.peerId !== targetPeerId) return node;
            found = true;
            if (node.isLocal || node.status === nextStatus) return node;
            return { ...node, status: nextStatus };
          });
          return areNodeListsEqual(previous, next) ? previous : next;
        });
        // If a newly paired peer appeared or a peer transitioned back online, fetch full metadata.
        if (!found || nextStatus === 'online') {
          void refreshNodes();
        }
        return;
      }

      void refreshNodes();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener(FRIDAY_NODES_UPDATED_EVENT, handleNodesUpdated);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener(FRIDAY_NODES_UPDATED_EVENT, handleNodesUpdated);
    };
  }, [refreshNodes]);

  const getSelfPairingInfo = useCallback(async () => {
    return readApiJson<WorkbenchNodeSelfPairingInfo>(await api.nodes.self());
  }, []);

  const createNode = useCallback<NodesContextValue['createNode']>(async (input) => {
    const data = await readApiJson<{ node: WorkbenchNodeInfo }>(await api.nodes.create(input));
    await refreshNodes();
    return data.node;
  }, [refreshNodes]);

  const updateNode = useCallback<NodesContextValue['updateNode']>(async (nodeId, patch) => {
    const targetId = normalizePeerId(nodeId, selfPeerIdRef.current);
    const data = await readApiJson<{ node: WorkbenchNodeInfo }>(await api.nodes.update(targetId, patch));
    await refreshNodes();
    return data.node;
  }, [refreshNodes]);

  const deleteNode = useCallback<NodesContextValue['deleteNode']>(async (nodeId) => {
    await readApiJson(await api.nodes.remove(nodeId));
    if (activeNodeIdRef.current === nodeId) {
      const fallbackSelf = selfPeerIdRef.current;
      activeNodeIdRef.current = fallbackSelf;
      setActiveNodeIdState(fallbackSelf);
      writeStoredActiveNodeId(fallbackSelf);
    }
    await refreshNodes();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_NODE_UNPAIRED_EVENT, { detail: { peerId: nodeId } }),
      );
    }
  }, [refreshNodes]);

  const testNode = useCallback<NodesContextValue['testNode']>(async (input) => {
    return readApiJson<WorkbenchNodeProbeResult>(await api.nodes.test(input));
  }, []);

  const registerMirroredNodes = useCallback((entries: readonly MirroredNodeInput[]) => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    setMirroredNodesRaw((previous) => {
      const byId = new Map<string, WorkbenchNodeInfo>();
      for (const existing of previous) {
        byId.set(existing.id, existing);
      }
      let mutated = false;
      for (const entry of entries) {
        const cleanId = entry.id?.trim();
        if (!cleanId || isLocalNode(cleanId, selfPeerIdRef.current)) continue;
        const prev = byId.get(cleanId);
        const nextDisplayName = entry.displayName?.trim() || prev?.displayName || cleanId;
        const nextPlatform = entry.platform?.trim() || prev?.platform;
        const nextStatus: 'online' | 'offline' = entry.status ?? prev?.status ?? 'offline';
        if (
          prev
          && prev.displayName === nextDisplayName
          && prev.platform === nextPlatform
          && prev.status === nextStatus
        ) {
          continue;
        }
        mutated = true;
        byId.set(cleanId, {
          id: cleanId,
          peerId: cleanId,
          displayName: nextDisplayName,
          ...(nextPlatform ? { platform: nextPlatform } : {}),
          status: nextStatus,
          isLocal: false,
        });
      }
      if (!mutated) return previous;
      return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    });
  }, []);

  const mirroredNodes = useMemo(() => {
    const directIds = new Set<string>();
    for (const node of nodes) {
      if (node.id) directIds.add(node.id);
      if (node.peerId) directIds.add(node.peerId);
    }
    return mirroredNodesRaw.filter(
      (node) => !directIds.has(node.id) && !isLocalNode(node.id, selfPeerId),
    );
  }, [mirroredNodesRaw, nodes, selfPeerId]);

  const onlineNodes = useMemo(
    () => nodes.filter((node) => isNodeOnline(node)),
    [nodes],
  );

  const activeNode = useMemo(
    () =>
      nodes.find((node) => node.id === activeNodeId)
      ?? mirroredNodes.find((node) => node.id === activeNodeId)
      ?? nodes.find((node) => node.isLocal)
      ?? nodes[0]
      ?? null,
    [activeNodeId, mirroredNodes, nodes],
  );

  const isLocalNodeId = useCallback(
    (nodeId?: string | null) => isLocalNode(nodeId, selfPeerId),
    [selfPeerId],
  );

  const isNodeOffline = useCallback(
    (nodeId?: string | null) => {
      if (isLocalNode(nodeId, selfPeerId)) return false;
      const targetId = normalizePeerId(nodeId, selfPeerId);
      if (!targetId) return false;
      const matched =
        nodes.find((node) => node.id === targetId || node.peerId === targetId)
        ?? mirroredNodes.find((node) => node.id === targetId || node.peerId === targetId);
      if (!matched) {
        // Unknown third-party relayed peerIds (not directly paired in `nodes`) are read-only offline by default.
        return !isLoading && nodes.length > 0;
      }
      return !isNodeOnline(matched);
    },
    [isLoading, mirroredNodes, nodes, selfPeerId],
  );

  const getNodeLabel = useCallback(
    (nodeId?: string | null) => {
      const targetId = normalizePeerId(nodeId, selfPeerId);
      const matched =
        nodes.find((node) => node.id === targetId || node.peerId === targetId)
        ?? mirroredNodes.find((node) => node.id === targetId || node.peerId === targetId);
      if (matched?.displayName?.trim()) return matched.displayName.trim();
      return isLocalNode(targetId, selfPeerId) ? '本机' : targetId;
    },
    [mirroredNodes, nodes, selfPeerId],
  );

  const getNodePlatform = useCallback(
    (nodeId?: string | null) => {
      const targetId = normalizePeerId(nodeId, selfPeerId);
      return (
        nodes.find((node) => node.id === targetId || node.peerId === targetId)?.platform
        ?? mirroredNodes.find((node) => node.id === targetId || node.peerId === targetId)?.platform
      );
    },
    [mirroredNodes, nodes, selfPeerId],
  );

  const value = useMemo<NodesContextValue>(() => ({
    selfPeerId,
    nodes,
    mirroredNodes,
    registerMirroredNodes,
    onlineNodes,
    activeNodeId,
    activeNode,
    setActiveNodeId,
    isLoading,
    isLocalNodeId,
    isNodeOffline,
    refreshNodes,
    getSelfPairingInfo,
    createNode,
    updateNode,
    deleteNode,
    testNode,
    getNodeLabel,
    getNodePlatform,
  }), [
    selfPeerId,
    nodes,
    mirroredNodes,
    registerMirroredNodes,
    onlineNodes,
    activeNodeId,
    activeNode,
    setActiveNodeId,
    isLoading,
    isLocalNodeId,
    isNodeOffline,
    refreshNodes,
    getSelfPairingInfo,
    createNode,
    updateNode,
    deleteNode,
    testNode,
    getNodeLabel,
    getNodePlatform,
  ]);

  return <NodesContext.Provider value={value}>{children}</NodesContext.Provider>;
}

const FALLBACK_NODES_CONTEXT: NodesContextValue = {
  selfPeerId: '',
  nodes: [],
  mirroredNodes: [],
  registerMirroredNodes: () => undefined,
  onlineNodes: [],
  activeNodeId: '',
  activeNode: null,
  setActiveNodeId: () => undefined,
  isLoading: false,
  isLocalNodeId: (nodeId?: string | null) => isLocalNode(nodeId),
  isNodeOffline: () => false,
  refreshNodes: async () => [],
  getSelfPairingInfo: async () => ({ id: '', hostname: 'localhost', port: 3001, nodeToken: '' }),
  createNode: async () => ({ id: '', displayName: '本机', status: 'online', isLocal: true }),
  updateNode: async () => ({ id: '', displayName: '本机', status: 'online', isLocal: true }),
  deleteNode: async () => undefined,
  testNode: async () => ({ ok: false, latencyMs: 0, error: 'NodesProvider not mounted' }),
  getNodeLabel: (nodeId?: string | null) => (isLocalNode(nodeId) ? '本机' : normalizePeerId(nodeId)),
  getNodePlatform: () => undefined,
};

/** Used by Sidebar, TasksProvider, AgentsProvider, GroupChatProvider and WorkspaceMain to inspect or switch peers. */
export function useNodes(): NodesContextValue {
  return useContext(NodesContext) ?? FALLBACK_NODES_CONTEXT;
}
