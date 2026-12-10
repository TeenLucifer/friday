import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api, readApiJson } from '@/shared/api';
import { LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type {
  WorkbenchNodeInfo,
  WorkbenchNodeProbeResult,
  WorkbenchNodeSelfPairingInfo,
} from '@/shared/types';

const ACTIVE_NODE_STORAGE_KEY = 'cloudcli.active-node-id';
const VISIBILITY_REFRESH_THROTTLE_MS = 5_000;

const FALLBACK_LOCAL_NODE: WorkbenchNodeInfo = {
  id: LOCAL_NODE_ID,
  name: '本机',
  displayName: '本机',
  status: 'online',
  isLocal: true,
};

export function isNodeOnline(
  node: Pick<WorkbenchNodeInfo, 'id' | 'isLocal' | 'status'> | null | undefined,
): boolean {
  if (!node) return false;
  return Boolean(node.isLocal || normalizeNodeId(node.id) === LOCAL_NODE_ID || node.status === 'online');
}

type NodesContextValue = {
  nodes: WorkbenchNodeInfo[];
  onlineNodes: WorkbenchNodeInfo[];
  activeNodeId: string;
  activeNode: WorkbenchNodeInfo;
  setActiveNodeId: (nodeId: string) => void;
  isLoading: boolean;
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
  getNodePlatform?: (nodeId?: string | null) => string | undefined;
};

const NodesContext = createContext<NodesContextValue | null>(null);

function readStoredActiveNodeId(): string {
  try {
    return normalizeNodeId(localStorage.getItem(ACTIVE_NODE_STORAGE_KEY));
  } catch {
    return LOCAL_NODE_ID;
  }
}

function writeStoredActiveNodeId(nodeId: string): void {
  try {
    localStorage.setItem(ACTIVE_NODE_STORAGE_KEY, nodeId);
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

/** Provides Hub/Node inventory, active machine switching and remote node pairing CRUD. */
export function NodesProvider({ children }: { children: ReactNode }) {
  const [nodes, setNodes] = useState<WorkbenchNodeInfo[]>([FALLBACK_LOCAL_NODE]);
  const [activeNodeId, setActiveNodeIdState] = useState<string>(readStoredActiveNodeId);
  const [isLoading, setIsLoading] = useState(true);
  const activeNodeIdRef = useRef(activeNodeId);
  const lastRefreshAtRef = useRef(0);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  const setActiveNodeId = useCallback((nodeId: string) => {
    const normalized = normalizeNodeId(nodeId);
    activeNodeIdRef.current = normalized;
    setActiveNodeIdState(normalized);
    writeStoredActiveNodeId(normalized);
  }, []);

  const refreshNodes = useCallback(async (): Promise<WorkbenchNodeInfo[]> => {
    lastRefreshAtRef.current = Date.now();
    try {
      const data = await readApiJson<{ nodes: WorkbenchNodeInfo[] }>(await api.nodes.list());
      const nextNodes = Array.isArray(data.nodes) && data.nodes.length > 0
        ? data.nodes
        : [FALLBACK_LOCAL_NODE];
      setNodes((previous) => (areNodeListsEqual(previous, nextNodes) ? previous : nextNodes));

      const current = activeNodeIdRef.current;
      const matched = nextNodes.find((node) => node.id === current);
      const shouldFallbackToLocal =
        current !== LOCAL_NODE_ID
        && (!matched || !isNodeOnline(matched));

      if (shouldFallbackToLocal) {
        activeNodeIdRef.current = LOCAL_NODE_ID;
        setActiveNodeIdState(LOCAL_NODE_ID);
        writeStoredActiveNodeId(LOCAL_NODE_ID);
      }
      return nextNodes;
    } catch {
      return [FALLBACK_LOCAL_NODE];
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshNodes();
  }, [refreshNodes]);

  const hasRemoteNodes = useMemo(() => nodes.some((node) => !node.isLocal), [nodes]);

  // Periodically refresh remote node online indicators when the page is visible.
  useEffect(() => {
    if (!hasRemoteNodes) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshNodes();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasRemoteNodes, refreshNodes]);

  // Immediately re-probe nodes when returning to the foreground (throttled >= 5s) or regaining connectivity.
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
    const handleNodesUpdated = () => {
      void refreshNodes();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener('friday:nodes-updated', handleNodesUpdated);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('friday:nodes-updated', handleNodesUpdated);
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
    const data = await readApiJson<{ node: WorkbenchNodeInfo }>(await api.nodes.update(nodeId, patch));
    await refreshNodes();
    return data.node;
  }, [refreshNodes]);

  const deleteNode = useCallback<NodesContextValue['deleteNode']>(async (nodeId) => {
    await readApiJson(await api.nodes.remove(nodeId));
    if (activeNodeIdRef.current === nodeId) {
      activeNodeIdRef.current = LOCAL_NODE_ID;
      setActiveNodeIdState(LOCAL_NODE_ID);
      writeStoredActiveNodeId(LOCAL_NODE_ID);
    }
    await refreshNodes();
  }, [refreshNodes]);

  const testNode = useCallback<NodesContextValue['testNode']>(async (input) => {
    return readApiJson<WorkbenchNodeProbeResult>(await api.nodes.test(input));
  }, []);

  const onlineNodes = useMemo(
    () => nodes.filter((node) => isNodeOnline(node)),
    [nodes],
  );

  const activeNode = useMemo(
    () => nodes.find((node) => node.id === activeNodeId) ?? nodes[0] ?? FALLBACK_LOCAL_NODE,
    [activeNodeId, nodes],
  );

  const getNodeLabel = useCallback(
    (nodeId?: string | null) => {
      const normalized = normalizeNodeId(nodeId);
      const matched = nodes.find((node) => node.id === normalized);
      return matched?.displayName ?? (normalized === LOCAL_NODE_ID ? '本机' : normalized);
    },
    [nodes],
  );

  const getNodePlatform = useCallback(
    (nodeId?: string | null) => {
      const normalized = normalizeNodeId(nodeId);
      return nodes.find((node) => normalizeNodeId(node.id) === normalized)?.platform;
    },
    [nodes],
  );

  const value = useMemo<NodesContextValue>(() => ({
    nodes,
    onlineNodes,
    activeNodeId,
    activeNode,
    setActiveNodeId,
    isLoading,
    refreshNodes,
    getSelfPairingInfo,
    createNode,
    updateNode,
    deleteNode,
    testNode,
    getNodeLabel,
    getNodePlatform,
  }), [
    nodes,
    onlineNodes,
    activeNodeId,
    activeNode,
    setActiveNodeId,
    isLoading,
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
  nodes: [FALLBACK_LOCAL_NODE],
  onlineNodes: [FALLBACK_LOCAL_NODE],
  activeNodeId: LOCAL_NODE_ID,
  activeNode: FALLBACK_LOCAL_NODE,
  setActiveNodeId: () => undefined,
  isLoading: false,
  refreshNodes: async () => [FALLBACK_LOCAL_NODE],
  getSelfPairingInfo: async () => ({ id: LOCAL_NODE_ID, hostname: 'localhost', port: 3001, nodeToken: '' }),
  createNode: async () => FALLBACK_LOCAL_NODE,
  updateNode: async () => FALLBACK_LOCAL_NODE,
  deleteNode: async () => undefined,
  testNode: async () => ({ ok: false, latencyMs: 0, error: 'NodesProvider not mounted' }),
  getNodeLabel: (nodeId?: string | null) => (normalizeNodeId(nodeId) === LOCAL_NODE_ID ? '本机' : normalizeNodeId(nodeId)),
  getNodePlatform: () => undefined,
};

/** Used by Sidebar, TasksProvider, WorkspaceMain and WorkspaceTaskContextBar to inspect or switch Hub/Node targets. */
export function useNodes(): NodesContextValue {
  return useContext(NodesContext) ?? FALLBACK_NODES_CONTEXT;
}
