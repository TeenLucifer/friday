import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { isNodeOnline, useNodes } from '@/modules/nodes';
import { FolderPickerModal } from '@/modules/tasks/components/FolderPickerModal';
import {
  FRIDAY_OPEN_FOLDER_PICKER_EVENT,
  type MountedFolderSummary,
  type OpenFolderPickerEventDetail,
  type OpenFolderResult,
  type TaskFolderRecord,
  type WorkbenchTasksLayoutPayload,
} from '@/modules/tasks/types';
import { requestRevealWorkspaceDirectory } from '@/shared/filesWorkspaceNav';
import {
  getRepoDisplayLabel,
  normalizeBoardTaskStatus,
  normalizeTaskProjectMemberRecord,
  resolveRepoPath,
  type BoardTaskStatus,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { api, fetchDeduplicatedGitStatus, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import {
  COORDINATOR_TASK_ID,
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_SYNC_DELTA_EVENT,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type {
  LLMProvider,
  SettingsMainTab,
  SyncDeltaEvent,
  SyncDomain,
  WorkbenchRepoInfo,
  WorkbenchTask,
  WorkbenchTaskPriority,
  WorkbenchTaskSessionBinding,
  WorkbenchTaskStatus,
} from '@/shared/types';

export type TaskDirectoryTarget = {
  name: string;
  path: string;
  nodeId?: string;
};

export type RepoGitSummary = {
  branch: string;
  added: number;
  modified: number;
  deleted: number;
  total: number;
};

export type NodeTaskSnapshot = {
  tasks: WorkbenchTask[];
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  workbenchProjectId: string | null;
  isLegacyWorkbench: boolean;
  tasksRoot: string;
  agentsRoot: string;
  mountedFolders: MountedFolderSummary[];
  repoGitSummaries: Record<string, RepoGitSummary>;
  isLoading: boolean;
  error: string | null;
  isOffline: boolean;
};

export type TaskWorkspaceActions = {
  openKanban: () => void;
  openQuotaBoard?: () => void;
  openPokedexBoard?: () => void;
  openNewTerminal?: () => void;
  openSettings?: (tab?: SettingsMainTab) => void;
  openTaskFile: (filePath: string, nodeId?: string) => void;
  openTaskSession: (
    session: WorkbenchTaskSessionBinding,
    preferredRepo?: string,
    taskId?: string,
    nodeId?: string,
  ) => void;
  launchTaskTerminal: (options: {
    taskId: string;
    repoName?: string;
    provider?: LLMProvider;
    isPlainShell?: boolean;
    nodeId?: string;
    agentId?: string;
    cwd?: string;
    label?: string;
  }) => void;
  syncSessionTabTitle?: (options: {
    sessionId: string;
    title: string;
    provider?: LLMProvider;
    nodeId?: string;
  }) => void;
};

export type TasksContextValue = {
  tasks: WorkbenchTask[];
  localFridayTask: WorkbenchTask | null;
  activeNodeId: string;
  focusedNodeId: string;
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  workbenchProjectId: string | null;
  isLegacyWorkbench: boolean;
  tasksRoot: string;
  agentsRoot: string;
  mountedFolders: MountedFolderSummary[];
  selectedTaskId: string | null;
  setSelectedTaskId: (taskId: string | null) => void;
  setFocusedTask: (taskId: string | null, nodeId?: string) => void;
  snapshotsByNode: Record<string, NodeTaskSnapshot>;
  getNodeSnapshot: (nodeId?: string | null) => NodeTaskSnapshot;
  openRepoByName: (repoName: string, nodeId?: string) => void;
  repoGitSummaries: Record<string, RepoGitSummary>;
  isLoading: boolean;
  isLoadingArchived: boolean;
  includeArchived: boolean;
  isActiveNodeOffline: boolean;
  error: string | null;
  refreshTasks: (nodeId?: string) => Promise<void>;
  loadArchivedTasks: (nodeId?: string) => Promise<void>;
  loadAllArchivedTasks: () => Promise<void>;
  createTask: (
    input: {
      id?: string;
      title: string;
      parentId?: string | null;
      status?: BoardTaskStatus;
      priority?: WorkbenchTaskPriority;
      description?: string;
      assigneeAgentId?: string | null;
      assigneeNodeId?: string | null;
      repos?: string[];
      sessions?: WorkbenchTaskSessionBinding[];
      goal?: string;
    },
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  openFolder: (
    payload: { folderPath: string; title?: string },
    nodeId?: string,
  ) => Promise<OpenFolderResult>;
  requestOpenFolderPicker: (options?: OpenFolderPickerEventDetail) => void;
  updateTask: (
    taskId: string,
    patch: {
      title?: string;
      parentId?: string | null;
      status?: BoardTaskStatus;
      priority?: WorkbenchTaskPriority;
      description?: string;
      assigneeAgentId?: string | null;
      assigneeNodeId?: string | null;
      repos?: string[];
      sessions?: WorkbenchTaskSessionBinding[];
    },
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  updateTaskStatus: (
    taskId: string,
    status: BoardTaskStatus,
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  renameSession: (
    taskId: string,
    sessionId: string,
    label: string,
    provider?: LLMProvider,
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  addChecklistItem: (
    taskId: string,
    payload: { text: string; done?: boolean; sortOrder?: number },
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  updateChecklistItem: (
    taskId: string,
    itemId: number,
    patch: { text?: string; done?: boolean; sortOrder?: number },
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  deleteChecklistItem: (taskId: string, itemId: number, nodeId?: string) => Promise<WorkbenchTask>;
  addArtifact: (
    taskId: string,
    payload: { path: string; label?: string },
    nodeId?: string,
  ) => Promise<WorkbenchTask>;
  deleteArtifact: (taskId: string, artifactId: number, nodeId?: string) => Promise<WorkbenchTask>;
  deleteTask: (taskId: string, nodeId?: string) => Promise<void>;
  workspaceActions: TaskWorkspaceActions;
  registerWorkspaceActions: (actions: TaskWorkspaceActions) => () => void;
};

const DEFAULT_ACTIONS: TaskWorkspaceActions = {
  openKanban: () => undefined,
  openQuotaBoard: () => undefined,
  openPokedexBoard: () => undefined,
  openNewTerminal: () => undefined,
  openTaskFile: () => undefined,
  openTaskSession: () => undefined,
  launchTaskTerminal: () => undefined,
  syncSessionTabTitle: () => undefined,
};

const EMPTY_SNAPSHOT: NodeTaskSnapshot = {
  tasks: [],
  availableRepos: [],
  workbenchRoot: '',
  workbenchProjectId: null,
  isLegacyWorkbench: true,
  tasksRoot: '',
  agentsRoot: '',
  mountedFolders: [],
  repoGitSummaries: {},
  isLoading: true,
  error: null,
  isOffline: false,
};

const TasksContext = createContext<TasksContextValue | null>(null);

export const SELECTED_TASK_STORAGE_KEY_V3 = 'friday.v3.selected-task-id';

const TASK_SYNC_DOMAINS = new Set<SyncDomain>([
  'task',
  'subtask',
  'task_member',
  'agent',
  'node',
]);

function normalizeWorkbenchTaskStatus(status: unknown): WorkbenchTaskStatus {
  return normalizeBoardTaskStatus(status) as WorkbenchTaskStatus;
}

function normalizeWorkbenchTask(task: WorkbenchTask, fallbackNodeId?: string): WorkbenchTask {
  const safeStatus = normalizeWorkbenchTaskStatus(task.status);
  const rawTask = task as WorkbenchTask & {
    members?: TaskProjectMemberRecord[];
  };
  const canonicalNodeId = normalizePeerId(rawTask.nodeId, fallbackNodeId);
  const normalizedMembers = Array.isArray(rawTask.members)
    ? rawTask.members.map((member) => normalizeTaskProjectMemberRecord(member, canonicalNodeId))
    : undefined;
  const normalizedAssigneeNodeId = rawTask.assigneeNodeId?.trim()
    ? normalizePeerId(rawTask.assigneeNodeId, canonicalNodeId)
    : rawTask.assigneeAgentId?.trim()
      ? canonicalNodeId
      : rawTask.assigneeNodeId;

  return {
    ...task,
    nodeId: canonicalNodeId,
    status: safeStatus,
    ...(normalizedMembers !== undefined ? { members: normalizedMembers } : {}),
    ...(normalizedAssigneeNodeId !== undefined ? { assigneeNodeId: normalizedAssigneeNodeId } : {}),
  };
}

function readStoredTaskId(): string | null {
  try {
    return localStorage.getItem(SELECTED_TASK_STORAGE_KEY_V3) || null;
  } catch {
    return null;
  }
}

/**
 * Local-First workbench tasks provider (`v3.0.0`):
 * - Reads all paired nodes' tasks (local + online remote + offline remote) directly from local SQLite mirror via `GET /api/tasks?scope=all` (zero cross-node HTTP fan-out).
 * - Reacts to `sync_delta` (`friday:sync-delta`) and `friday:node-unpaired` events in real time.
 * - Routes mutations on online peers through `/api/nodes/:peerId/proxy` (returning `syncOp` for 0ms local materialization).
 */
export function TasksProvider({ children }: { children: ReactNode }) {
  const { subscribe } = useWebSocket();
  const { selfPeerId, nodes = [], mirroredNodes = [], activeNodeId, activeNode, registerMirroredNodes } = useNodes();

  const [snapshotsByNode, setSnapshotsByNode] = useState<Record<string, NodeTaskSnapshot>>({});
  const [selectedTaskId, setSelectedTaskIdState] = useState<string | null>(readStoredTaskId);
  const [focusedNodeId, setFocusedNodeId] = useState<string>(activeNodeId);
  const [includeArchived, setIncludeArchived] = useState(true);
  const [isLoadingArchived, setIsLoadingArchived] = useState(false);
  const [globalFolderPicker, setGlobalFolderPicker] = useState<{
    nodeId: string;
    initialPath?: string;
  } | null>(null);

  const actionsRef = useRef<TaskWorkspaceActions>(DEFAULT_ACTIONS);
  const selfPeerIdRef = useRef(selfPeerId);
  const nodesRef = useRef(nodes);
  const registerMirroredNodesRef = useRef(registerMirroredNodes);
  const snapshotsRef = useRef(snapshotsByNode);
  const activeNodeIdRef = useRef(activeNodeId);
  const focusedNodeIdRef = useRef(focusedNodeId);
  const includeArchivedRef = useRef(includeArchived);
  const fetchAllSeqRef = useRef(0);
  const remoteMetaFetchedRef = useRef(new Set<string>());

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  useEffect(() => {
    registerMirroredNodesRef.current = registerMirroredNodes;
  }, [registerMirroredNodes]);

  useEffect(() => {
    snapshotsRef.current = snapshotsByNode;
  }, [snapshotsByNode]);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  useEffect(() => {
    focusedNodeIdRef.current = focusedNodeId;
  }, [focusedNodeId]);

  useEffect(() => {
    includeArchivedRef.current = includeArchived;
  }, [includeArchived]);

  // Keep focusedNodeId synced when selfPeerId/activeNodeId resolves on boot.
  useEffect(() => {
    if (!focusedNodeId && activeNodeId) {
      setFocusedNodeId(activeNodeId);
    }
  }, [activeNodeId, focusedNodeId]);

  const resolveSelfPeerId = useCallback((): string => {
    if (selfPeerIdRef.current) return selfPeerIdRef.current;
    const localNode = nodesRef.current.find((node) => node.isLocal);
    return localNode?.id ?? '';
  }, []);

  const getNodeSnapshot = useCallback((nodeId?: string | null): NodeTaskSnapshot => {
    const key = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    return snapshotsByNode[key] ?? EMPTY_SNAPSHOT;
  }, [resolveSelfPeerId, snapshotsByNode]);

  // Lazily fetches an online remote peer's workbenchRoot/availableRepos when needed for Files navigation / editing.
  const hydrateRemoteWorkbenchMetadata = useCallback(async (remotePeerId: string): Promise<NodeTaskSnapshot | null> => {
    const selfId = resolveSelfPeerId();
    const targetPeerId = normalizePeerId(remotePeerId, selfId);
    if (!targetPeerId || isLocalNode(targetPeerId, selfId)) return snapshotsRef.current[targetPeerId] ?? null;
    const peerNode = nodesRef.current.find((n) => n.id === targetPeerId);
    if (peerNode && !isNodeOnline(peerNode)) return null;
    if (remoteMetaFetchedRef.current.has(targetPeerId)) return snapshotsRef.current[targetPeerId] ?? null;
    remoteMetaFetchedRef.current.add(targetPeerId);
    try {
      const response = await api.tasks.listForNode(targetPeerId);
      const payload = await readApiJson<WorkbenchTasksLayoutPayload>(response);
      let hydrated: NodeTaskSnapshot | null = null;
      setSnapshotsByNode((previous) => {
        const existing = previous[targetPeerId] ?? { ...EMPTY_SNAPSHOT, isLoading: false };
        const nextSnap: NodeTaskSnapshot = {
          ...existing,
          availableRepos: Array.isArray(payload.availableRepos) ? payload.availableRepos : existing.availableRepos,
          workbenchRoot: typeof payload.workbenchRoot === 'string' ? payload.workbenchRoot : existing.workbenchRoot,
          workbenchProjectId: payload.workbenchProjectId !== undefined ? payload.workbenchProjectId : existing.workbenchProjectId,
          isLegacyWorkbench: typeof payload.isLegacyWorkbench === 'boolean' ? payload.isLegacyWorkbench : existing.isLegacyWorkbench,
          tasksRoot: typeof payload.tasksRoot === 'string' ? payload.tasksRoot : existing.tasksRoot,
          agentsRoot: typeof payload.agentsRoot === 'string' ? payload.agentsRoot : existing.agentsRoot,
          mountedFolders: Array.isArray(payload.mountedFolders) ? payload.mountedFolders : existing.mountedFolders,
        };
        hydrated = nextSnap;
        snapshotsRef.current = { ...snapshotsRef.current, [targetPeerId]: nextSnap };
        return { ...previous, [targetPeerId]: nextSnap };
      });
      return hydrated ?? snapshotsRef.current[targetPeerId] ?? null;
    } catch {
      remoteMetaFetchedRef.current.delete(targetPeerId);
      return null;
    }
  }, [resolveSelfPeerId]);

  const openRepoByName = useCallback((repoName: string, nodeId?: string) => {
    const trimmed = repoName.trim();
    if (!trimmed) return;
    const selfId = resolveSelfPeerId();
    const targetNodeId = normalizePeerId(nodeId ?? activeNodeIdRef.current, selfId);
    const peerNode = nodesRef.current.find((n) => n.id === targetNodeId);
    if (peerNode && !isNodeOnline(peerNode)) return;
    const normKey = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const revealFromSnapshot = (snapshot: NodeTaskSnapshot): boolean => {
      const mountedMatch = (snapshot.mountedFolders ?? []).find((folder) => {
        const folderNorm = folder.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return folderNorm === normKey || folder.name.toLowerCase() === normKey;
      });
      if (mountedMatch?.path) {
        requestRevealWorkspaceDirectory({
          name: mountedMatch.name || getRepoDisplayLabel(mountedMatch.path),
          path: mountedMatch.path,
          nodeId: targetNodeId,
        });
        return true;
      }
      const targetPath = resolveRepoPath(trimmed, snapshot.availableRepos, snapshot.workbenchRoot);
      if (!targetPath) return false;
      const matched = snapshot.availableRepos.find((repo) => repo.name.toLowerCase() === trimmed.toLowerCase());
      const displayName = matched?.name ?? getRepoDisplayLabel(trimmed);
      requestRevealWorkspaceDirectory({ name: displayName, path: targetPath, nodeId: targetNodeId });
      return true;
    };
    const snapshot = snapshotsRef.current[targetNodeId] ?? EMPTY_SNAPSHOT;
    if (revealFromSnapshot(snapshot)) return;
    if (isRemoteNode(targetNodeId, selfId)) {
      void hydrateRemoteWorkbenchMetadata(targetNodeId).then((hydrated) => {
        if (hydrated) {
          revealFromSnapshot(hydrated);
        }
      });
    }
  }, [hydrateRemoteWorkbenchMetadata, resolveSelfPeerId]);

  const setFocusedTask = useCallback((taskId: string | null, nodeId?: string) => {
    const resolvedNodeId = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    setFocusedNodeId(resolvedNodeId);
    setSelectedTaskIdState(taskId);
    try {
      if (taskId) localStorage.setItem(SELECTED_TASK_STORAGE_KEY_V3, taskId);
      else localStorage.removeItem(SELECTED_TASK_STORAGE_KEY_V3);
    } catch {
      // Selection still works in memory when storage is unavailable.
    }
  }, [resolveSelfPeerId]);

  const setSelectedTaskId = useCallback((taskId: string | null) => {
    setFocusedTask(taskId, activeNodeIdRef.current);
  }, [setFocusedTask]);

  /**
   * Single Local-First read (`GET /api/tasks?scope=all`) hydrating every paired node (local, online remote,
   * AND offline remote) from the local SQLite mirror without any cross-node HTTP fan-out.
   */
  const fetchAllTasks = useCallback(async (
    options?: { includeArchived?: boolean; silent?: boolean },
  ) => {
    const requestSeq = ++fetchAllSeqRef.current;
    const shouldIncludeArchived = options?.includeArchived ?? includeArchivedRef.current;
    const silent = Boolean(options?.silent);
    const selfId = resolveSelfPeerId();

    if (!silent && Object.keys(snapshotsRef.current).length === 0 && selfId) {
      setSnapshotsByNode((previous) => ({
        ...previous,
        [selfId]: { ...(previous[selfId] ?? EMPTY_SNAPSHOT), isLoading: true },
      }));
    }

    try {
      const response = await api.tasks.list({
        scope: 'all',
        ...(shouldIncludeArchived ? { includeArchived: true } : {}),
      });
      const payload = await readApiJson<WorkbenchTasksLayoutPayload>(response);
      if (fetchAllSeqRef.current !== requestSeq) {
        return;
      }

      const currentSelfId = resolveSelfPeerId();
      const grouped = new Map<string, WorkbenchTask[]>();

      // Ensure every known paired node (online or offline) has a snapshot bucket.
      if (currentSelfId) {
        grouped.set(currentSelfId, []);
      }
      for (const node of nodesRef.current) {
        if (node.id && !grouped.has(node.id)) {
          grouped.set(node.id, []);
        }
      }

      const discoveredMirroredNodes = new Map<string, string>();

      for (const rawTask of payload.tasks ?? []) {
        const ownerId = normalizePeerId(rawTask.nodeId, currentSelfId);
        const normalized = normalizeWorkbenchTask(rawTask, ownerId);
        const bucket = grouped.get(ownerId);
        if (bucket) {
          bucket.push(normalized);
        } else {
          grouped.set(ownerId, [normalized]);
        }
        const rawNodeName = (rawTask as WorkbenchTask & { nodeName?: string }).nodeName?.trim();
        if (
          ownerId
          && !isLocalNode(ownerId, currentSelfId)
          && !nodesRef.current.some((node) => node.id === ownerId)
        ) {
          if (!discoveredMirroredNodes.has(ownerId) || rawNodeName) {
            discoveredMirroredNodes.set(ownerId, rawNodeName || discoveredMirroredNodes.get(ownerId) || ownerId);
          }
        }
      }

      if (discoveredMirroredNodes.size > 0) {
        registerMirroredNodesRef.current?.(
          Array.from(discoveredMirroredNodes.entries()).map(([id, displayName]) => ({
            id,
            displayName,
            status: 'offline',
          })),
        );
      }

      const nodeStatusById = new Map(nodesRef.current.map((node) => [node.id, node]));
      const nextSnapshots: Record<string, NodeTaskSnapshot> = {};

      for (const [peerId, peerTasks] of grouped) {
        const previousSnap = snapshotsRef.current[peerId];
        const peerInfo = nodeStatusById.get(peerId);
        const isLocalBucket = isLocalNode(peerId, currentSelfId) || Boolean(peerInfo?.isLocal);
        const offline = !isLocalBucket && !(peerInfo && isNodeOnline(peerInfo));

        nextSnapshots[peerId] = {
          tasks: peerTasks,
          availableRepos: isLocalBucket
            ? (payload.availableRepos ?? [])
            : (previousSnap?.availableRepos ?? []),
          workbenchRoot: isLocalBucket
            ? (payload.workbenchRoot ?? '')
            : (previousSnap?.workbenchRoot ?? ''),
          workbenchProjectId: isLocalBucket
            ? (payload.workbenchProjectId ?? null)
            : (previousSnap?.workbenchProjectId ?? null),
          isLegacyWorkbench: isLocalBucket
            ? (typeof payload.isLegacyWorkbench === 'boolean' ? payload.isLegacyWorkbench : true)
            : (previousSnap?.isLegacyWorkbench ?? true),
          tasksRoot: isLocalBucket
            ? (payload.tasksRoot ?? '')
            : (previousSnap?.tasksRoot ?? ''),
          agentsRoot: isLocalBucket
            ? (payload.agentsRoot ?? '')
            : (previousSnap?.agentsRoot ?? ''),
          mountedFolders: isLocalBucket
            ? (Array.isArray(payload.mountedFolders) ? payload.mountedFolders : [])
            : (previousSnap?.mountedFolders ?? []),
          repoGitSummaries: previousSnap?.repoGitSummaries ?? {},
          isLoading: false,
          error: null,
          isOffline: offline,
        };
      }

      snapshotsRef.current = nextSnapshots;
      setSnapshotsByNode(nextSnapshots);

      const activeKey = normalizePeerId(activeNodeIdRef.current, currentSelfId);
      const activeTasks = nextSnapshots[activeKey]?.tasks ?? [];
      setSelectedTaskIdState((current) => {
        if (current === COORDINATOR_TASK_ID) return current;
        if (current && activeTasks.some((task) => task.id === current)) return current;
        return activeTasks.find((task) => task.status !== 'archived')?.id ?? activeTasks[0]?.id ?? null;
      });
    } catch (err) {
      if (fetchAllSeqRef.current !== requestSeq) {
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to load tasks';
      const fallbackKey = resolveSelfPeerId();
      if (fallbackKey) {
        setSnapshotsByNode((previous) => ({
          ...previous,
          [fallbackKey]: {
            ...(previous[fallbackKey] ?? EMPTY_SNAPSHOT),
            isLoading: false,
            error: message,
          },
        }));
      }
    }
  }, [resolveSelfPeerId]);

  const refreshTasks = useCallback(async (_nodeId?: string) => {
    await fetchAllTasks({ silent: true });
  }, [fetchAllTasks]);

  const loadArchivedTasks = useCallback(async (_nodeId?: string) => {
    includeArchivedRef.current = true;
    setIncludeArchived(true);
    setIsLoadingArchived(true);
    try {
      await fetchAllTasks({ includeArchived: true, silent: true });
    } finally {
      setIsLoadingArchived(false);
    }
  }, [fetchAllTasks]);

  const loadAllArchivedTasks = useCallback(async () => {
    await loadArchivedTasks();
  }, [loadArchivedTasks]);

  // Initial local-first hydration as soon as selfPeerId / nodes bootstrap (or immediately in standalone mocks).
  useEffect(() => {
    void fetchAllTasks({ silent: false });
  }, [fetchAllTasks, selfPeerId]);

  // Reflect 0ms node online/offline transitions and node additions/removals into snapshot metadata
  // WITHOUT dropping offline or synced 2-hop mirrored node tasks (read-only mirror stays visible!).
  useEffect(() => {
    const mergedNodes = [...nodes];
    const knownNodeIds = new Set(nodes.map((node) => node.id));
    for (const mirrored of mirroredNodes) {
      if (mirrored.id && !knownNodeIds.has(mirrored.id)) {
        knownNodeIds.add(mirrored.id);
        mergedNodes.push(mirrored);
      }
    }
    setSnapshotsByNode((previous) => {
      let changed = false;
      const next: Record<string, NodeTaskSnapshot> = { ...previous };

      for (const node of mergedNodes) {
        const offline = !node.isLocal && !isNodeOnline(node);
        const existing = next[node.id];
        if (!existing) {
          next[node.id] = {
            ...EMPTY_SNAPSHOT,
            isLoading: false,
            isOffline: offline,
          };
          changed = true;
        } else if (existing.isOffline !== offline) {
          next[node.id] = { ...existing, isOffline: offline };
          changed = true;
        }
      }

      // Drop snapshots belonging to peers removed via Unpair once nodes list is populated.
      if (knownNodeIds.size > 0) {
        for (const key of Object.keys(next)) {
          if (!knownNodeIds.has(key)) {
            delete next[key];
            remoteMetaFetchedRef.current.delete(key);
            changed = true;
          }
        }
      }

      if (!changed) return previous;
      snapshotsRef.current = next;
      return next;
    });
  }, [mirroredNodes, nodes, selfPeerId]);

  // Lazily fetch remote workbench metadata (availableRepos / workbenchRoot) when viewing or focusing an online remote node.
  useEffect(() => {
    const candidates = new Set<string>();
    const normalizedActive = normalizePeerId(activeNodeId, selfPeerId);
    const normalizedFocused = normalizePeerId(focusedNodeId, selfPeerId);
    if (normalizedActive && !isLocalNode(normalizedActive, selfPeerId)) {
      candidates.add(normalizedActive);
    }
    if (normalizedFocused && !isLocalNode(normalizedFocused, selfPeerId)) {
      candidates.add(normalizedFocused);
    }
    for (const targetPeer of candidates) {
      const peerInfo = nodes.find((n) => n.id === targetPeer);
      if (peerInfo && isNodeOnline(peerInfo)) {
        void hydrateRemoteWorkbenchMetadata(targetPeer);
      }
    }
  }, [activeNodeId, focusedNodeId, hydrateRemoteWorkbenchMetadata, nodes, selfPeerId]);

  // Local WebSocket live updates (`tasks_updated`, `sync_delta`, `projects_updated`).
  useEffect(() => {
    return subscribe((message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      const event = message as Record<string, unknown>;
      if (event.type === 'tasks_updated') {
        void fetchAllTasks({ silent: true });
        return;
      }
      if (event.type === 'sync_delta') {
        const domains = Array.isArray(event.domains) ? (event.domains as SyncDomain[]) : [];
        if (domains.length === 0 || domains.some((domain) => TASK_SYNC_DOMAINS.has(domain))) {
          void fetchAllTasks({ silent: true });
        }
        return;
      }
      if (event.type === 'projects_updated' && event.kind === 'session_upserted') {
        const sessionObj = event.session as { id?: string; summary?: string } | undefined;
        const summary = typeof sessionObj?.summary === 'string' ? sessionObj.summary.trim() : '';
        if (!summary) return;
        const ids = new Set(
          [event.sessionId, event.providerSessionId, sessionObj?.id]
            .filter((value): value is string => typeof value === 'string' && value.length > 0),
        );
        if (ids.size === 0) return;
        const isPlaceholderLabel = (label?: string) => !label || label === 'Untitled AGY Session' || label === 'New Session';
        if (isPlaceholderLabel(summary)) return;
        const selfKey = resolveSelfPeerId();
        const currentLocalSnap = selfKey ? snapshotsRef.current[selfKey] : undefined;
        if (!currentLocalSnap) return;
        const hasUpdatableSession = currentLocalSnap.tasks.some((task) =>
          task.sessions.some((s) => ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary),
        );
        if (!hasUpdatableSession) return;
        setSnapshotsByNode((previous) => {
          const localSnap = previous[selfKey];
          if (!localSnap) return previous;
          let changed = false;
          const nextTasks = localSnap.tasks.map((task) => {
            if (!task.sessions.some((s) => ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary)) {
              return task;
            }
            changed = true;
            return {
              ...task,
              sessions: task.sessions.map((s) =>
                ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary
                  ? { ...s, label: summary }
                  : s,
              ),
            };
          });
          if (!changed) return previous;
          const next = { ...previous, [selfKey]: { ...localSnap, tasks: nextTasks } };
          snapshotsRef.current = next;
          return next;
        });
      }
    });
  }, [fetchAllTasks, resolveSelfPeerId, subscribe]);

  // Listen to `friday:sync-delta`, `friday:tasks-updated`, and `friday:node-unpaired` dispatched across contexts.
  useEffect(() => {
    const handleSyncDelta = (event: Event) => {
      const detail = (event as CustomEvent<Partial<SyncDeltaEvent> | undefined>).detail;
      const domains = Array.isArray(detail?.domains) ? detail.domains : [];
      if (domains.length === 0 || domains.some((domain) => TASK_SYNC_DOMAINS.has(domain))) {
        void fetchAllTasks({ silent: true });
      }
    };
    const handleTasksUpdated = () => {
      void fetchAllTasks({ silent: true });
    };
    const handleNodeUnpaired = (event: Event) => {
      const peerId = (event as CustomEvent<{ peerId?: string } | undefined>).detail?.peerId?.trim();
      if (peerId) {
        remoteMetaFetchedRef.current.delete(peerId);
      }
      void fetchAllTasks({ silent: true });
    };

    window.addEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
    window.addEventListener('friday:tasks-updated', handleTasksUpdated);
    window.addEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
    return () => {
      window.removeEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
      window.removeEventListener('friday:tasks-updated', handleTasksUpdated);
      window.removeEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
    };
  }, [fetchAllTasks, resolveSelfPeerId]);

  const resolvedSelfKey = resolveSelfPeerId();
  const normalizedActiveNodeId = normalizePeerId(activeNodeId, resolvedSelfKey);
  const normalizedFocusedNodeId = normalizePeerId(focusedNodeId, resolvedSelfKey);
  const activeSnapshot = snapshotsByNode[normalizedActiveNodeId] ?? EMPTY_SNAPSHOT;
  const localSnapshot = snapshotsByNode[resolvedSelfKey] ?? EMPTY_SNAPSHOT;
  const focusedSnapshot = snapshotsByNode[normalizedFocusedNodeId] ?? EMPTY_SNAPSHOT;

  const localFridayTask = useMemo(
    () => localSnapshot.tasks.find((task) => task.id === COORDINATOR_TASK_ID) ?? null,
    [localSnapshot.tasks],
  );

  const focusedLinkedRepoKey = useMemo(() => {
    const names = new Set<string>();
    for (const task of focusedSnapshot.tasks) {
      for (const repo of task.repos) {
        if (repo.trim()) names.add(repo.trim());
      }
    }
    return [...names].sort().join('\n');
  }, [focusedSnapshot.tasks]);

  const isFocusedNodeOfflineByRegistry = useMemo(() => {
    if (isLocalNode(normalizedFocusedNodeId, selfPeerId)) return false;
    const node = nodes.find((item) => item.id === normalizedFocusedNodeId);
    return Boolean(node && !isNodeOnline(node));
  }, [nodes, normalizedFocusedNodeId, selfPeerId]);

  // Periodically polls lightweight Git status counts for repos/folders referenced by the focused ONLINE node's tasks.
  useEffect(() => {
    const targetNodeId = normalizedFocusedNodeId;
    const wbProjectId = focusedSnapshot.workbenchProjectId;
    const wbRoot = focusedSnapshot.workbenchRoot;
    const availRepos = focusedSnapshot.availableRepos;
    const mountedFolders = focusedSnapshot.mountedFolders;
    const taskFolders: TaskFolderRecord[] = focusedSnapshot.tasks.flatMap((task) => {
      const folders = (task as WorkbenchTask & { folders?: TaskFolderRecord[] }).folders;
      return Array.isArray(folders) ? folders : [];
    });
    if (!targetNodeId || !focusedLinkedRepoKey || focusedSnapshot.isOffline || isFocusedNodeOfflineByRegistry) {
      return;
    }
    if (!wbProjectId && mountedFolders.length === 0 && taskFolders.length === 0) {
      return;
    }
    let disposed = false;
    let lastFocusFetchAt = 0;
    const FOCUS_COOLDOWN_MS = 3_000;
    const repoNames = focusedLinkedRepoKey.split('\n').filter(Boolean);

    const resolveGitTarget = (repoName: string): { projectId: string; repoPath: string } | null => {
      const repoPath = resolveRepoPath(repoName, availRepos, wbRoot);
      const normKey = (repoPath || repoName).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const matchedMounted = mountedFolders.find((folder) => {
        const fNorm = folder.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return fNorm === normKey || folder.name.toLowerCase() === repoName.toLowerCase();
      });
      if (matchedMounted?.projectId && matchedMounted.path) {
        return { projectId: matchedMounted.projectId, repoPath: matchedMounted.path };
      }
      const matchedTaskFolder = taskFolders.find((folder) => {
        const fNorm = folder.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return fNorm === normKey || folder.name.toLowerCase() === repoName.toLowerCase();
      });
      if (matchedTaskFolder?.projectId && matchedTaskFolder.path) {
        return { projectId: matchedTaskFolder.projectId, repoPath: matchedTaskFolder.path };
      }
      if (wbProjectId && repoPath) {
        return { projectId: wbProjectId, repoPath };
      }
      return null;
    };

    const fetchCounts = async () => {
      const updates: Record<string, RepoGitSummary> = {};
      await Promise.all(
        repoNames.map(async (repoName) => {
          const target = resolveGitTarget(repoName);
          if (!target) return;
          try {
            const status = await fetchDeduplicatedGitStatus(target.projectId, target.repoPath, targetNodeId, {
              statusFetcher: api.git.status,
            });
            if (!status || status.error || status.notGitRepository) return;
            const deletedSet = new Set(status.deleted ?? []);
            const addedSet = new Set([...(status.added ?? []), ...(status.untracked ?? [])]);
            const modifiedSet = new Set((status.modified ?? []).filter((f) => !deletedSet.has(f) && !addedSet.has(f)));
            const added = addedSet.size;
            const modified = modifiedSet.size;
            const deleted = deletedSet.size;
            updates[repoName.toLowerCase()] = {
              branch: status.branch || '',
              added,
              modified,
              deleted,
              total: added + modified + deleted,
            };
          } catch {
            // Non-git or inaccessible repos simply omit badges.
          }
        }),
      );
      if (!disposed) {
        setSnapshotsByNode((previous) => {
          const currentSnap = previous[targetNodeId];
          if (!currentSnap) return previous;
          const merged = { ...currentSnap.repoGitSummaries, ...updates };
          if (JSON.stringify(currentSnap.repoGitSummaries) === JSON.stringify(merged)) {
            return previous;
          }
          return {
            ...previous,
            [targetNodeId]: { ...currentSnap, repoGitSummaries: merged },
          };
        });
      }
    };

    void fetchCounts();
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchCounts();
    }, 15_000);
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusFetchAt < FOCUS_COOLDOWN_MS) return;
      lastFocusFetchAt = now;
      void fetchCounts();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [
    focusedLinkedRepoKey,
    focusedSnapshot.availableRepos,
    focusedSnapshot.isOffline,
    focusedSnapshot.mountedFolders,
    focusedSnapshot.tasks,
    focusedSnapshot.workbenchProjectId,
    focusedSnapshot.workbenchRoot,
    isFocusedNodeOfflineByRegistry,
    normalizedFocusedNodeId,
  ]);

  const upsertTaskState = useCallback((updated: WorkbenchTask, nodeId: string) => {
    const targetNode = normalizePeerId(nodeId, resolveSelfPeerId());
    const normalized = normalizeWorkbenchTask(updated, targetNode);
    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode] ?? { ...EMPTY_SNAPSHOT, isLoading: false };
      const exists = snap.tasks.some((item) => item.id === normalized.id);
      const nextTasks = exists
        ? snap.tasks.map((item) => (item.id === normalized.id ? normalized : item))
        : [normalized, ...snap.tasks];
      const next = {
        ...previous,
        [targetNode]: { ...snap, tasks: nextTasks },
      };
      snapshotsRef.current = next;
      return next;
    });
  }, [resolveSelfPeerId]);

  const createTask = useCallback<TasksContextValue['createTask']>(async (input, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    const outboundAssigneeNodeId =
      input.assigneeAgentId === null
        ? null
        : input.assigneeNodeId?.trim()
          ? normalizePeerId(input.assigneeNodeId)
          : input.assigneeNodeId;
    const payload = {
      ...input,
      ...(outboundAssigneeNodeId !== undefined ? { assigneeNodeId: outboundAssigneeNodeId } : {}),
    } as Parameters<typeof api.tasks.create>[0];
    const data = await readApiJson<{ task: WorkbenchTask }>(await api.tasks.create(payload, targetNode));
    const normalized = normalizeWorkbenchTask(data.task, targetNode);
    upsertTaskState(normalized, targetNode);
    setFocusedTask(normalized.id, targetNode);
    return normalized;
  }, [resolveSelfPeerId, setFocusedTask, upsertTaskState]);

  const openFolder = useCallback<TasksContextValue['openFolder']>(async (payload, nodeId) => {
    const selfId = resolveSelfPeerId();
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, selfId);
    const data = await readApiJson<OpenFolderResult>(await api.tasks.openFolder(payload, targetNode));
    const normalized = normalizeWorkbenchTask(data.task, targetNode);
    upsertTaskState(normalized, targetNode);
    setFocusedTask(normalized.id, targetNode);
    void fetchAllTasks({ silent: true });
    if (isRemoteNode(targetNode, selfId)) {
      remoteMetaFetchedRef.current.delete(targetNode);
      void hydrateRemoteWorkbenchMetadata(targetNode);
    }
    return {
      ...data,
      task: normalized as OpenFolderResult['task'],
    };
  }, [fetchAllTasks, hydrateRemoteWorkbenchMetadata, resolveSelfPeerId, setFocusedTask, upsertTaskState]);

  const requestOpenFolderPicker = useCallback<TasksContextValue['requestOpenFolderPicker']>((options) => {
    const selfId = resolveSelfPeerId();
    const targetNode = normalizePeerId(options?.nodeId ?? activeNodeIdRef.current, selfId);
    setGlobalFolderPicker({
      nodeId: targetNode,
      ...(options?.initialPath ? { initialPath: options.initialPath } : {}),
    });
  }, [resolveSelfPeerId]);

  useEffect(() => {
    const handleOpenFolderPicker = (event: Event) => {
      const detail = (event as CustomEvent<OpenFolderPickerEventDetail | undefined>).detail;
      requestOpenFolderPicker(detail);
    };
    window.addEventListener(FRIDAY_OPEN_FOLDER_PICKER_EVENT, handleOpenFolderPicker);
    return () => window.removeEventListener(FRIDAY_OPEN_FOLDER_PICKER_EVENT, handleOpenFolderPicker);
  }, [requestOpenFolderPicker]);

  const updateTask = useCallback<TasksContextValue['updateTask']>(async (taskId, patch, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());

    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode];
      if (!snap) return previous;
      return {
        ...previous,
        [targetNode]: {
          ...snap,
          tasks: snap.tasks.map((item) => {
            if (item.id !== taskId) return item;
            const next: WorkbenchTask = {
              ...item,
              ...(patch.title !== undefined ? { title: patch.title } : {}),
              ...(patch.status !== undefined ? { status: patch.status as WorkbenchTaskStatus } : {}),
              ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
              ...(patch.description !== undefined ? { description: patch.description } : {}),
              ...(patch.assigneeAgentId !== undefined ? { assigneeAgentId: patch.assigneeAgentId } : {}),
              ...(patch.assigneeNodeId !== undefined ? { assigneeNodeId: patch.assigneeNodeId } : {}),
              ...(patch.assigneeAgentId === null && patch.assigneeNodeId === undefined ? { assigneeNodeId: null } : {}),
              ...(patch.repos !== undefined ? { repos: patch.repos } : {}),
              ...(patch.sessions !== undefined ? { sessions: patch.sessions } : {}),
            };
            if (patch.parentId === null || patch.parentId === '') {
              delete next.parentId;
            } else if (patch.parentId !== undefined) {
              next.parentId = patch.parentId;
            }
            return next;
          }),
        },
      };
    });

    try {
      const outboundAssigneeNodeId =
        patch.assigneeAgentId === null
          ? null
          : patch.assigneeNodeId?.trim()
            ? normalizePeerId(patch.assigneeNodeId)
            : patch.assigneeNodeId;
      const apiPatch = {
        ...patch,
        ...(outboundAssigneeNodeId !== undefined ? { assigneeNodeId: outboundAssigneeNodeId } : {}),
      } as Parameters<typeof api.tasks.update>[1];
      const data = await readApiJson<{ task: WorkbenchTask }>(await api.tasks.update(taskId, apiPatch, targetNode));
      const normalized = normalizeWorkbenchTask(data.task, targetNode);
      upsertTaskState(normalized, targetNode);
      if (patch.repos !== undefined) {
        const selfId = resolveSelfPeerId();
        void fetchAllTasks({ silent: true });
        if (isRemoteNode(targetNode, selfId)) {
          remoteMetaFetchedRef.current.delete(targetNode);
          void hydrateRemoteWorkbenchMetadata(targetNode);
        }
      }
      return normalized;
    } catch (err) {
      void fetchAllTasks({ silent: true });
      throw err;
    }
  }, [fetchAllTasks, hydrateRemoteWorkbenchMetadata, resolveSelfPeerId, upsertTaskState]);

  const updateTaskStatus = useCallback<TasksContextValue['updateTaskStatus']>(
    async (taskId, status, nodeId) => updateTask(taskId, { status }, nodeId),
    [updateTask],
  );

  const renameSession = useCallback<TasksContextValue['renameSession']>(
    async (taskId, sessionId, label, provider, nodeId) => {
      const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
      const trimmed = label.trim();

      setSnapshotsByNode((previous) => {
        const snap = previous[targetNode];
        if (!snap) return previous;
        return {
          ...previous,
          [targetNode]: {
            ...snap,
            tasks: snap.tasks.map((item) => {
              if (item.id !== taskId) return item;
              return {
                ...item,
                sessions: item.sessions.map((session) => {
                  if (session.id !== sessionId) return session;
                  if (provider && session.provider !== provider) return session;
                  if (trimmed) {
                    return { ...session, label: trimmed };
                  }
                  const { label: _removed, ...rest } = session;
                  return rest;
                }),
              };
            }),
          },
        };
      });

      try {
        const data = await readApiJson<{ task: WorkbenchTask }>(
          await api.tasks.renameSession(taskId, sessionId, { label: trimmed, provider }, targetNode),
        );
        upsertTaskState(data.task, targetNode);
        return data.task;
      } catch (err) {
        void fetchAllTasks({ silent: true });
        throw err;
      }
    },
    [fetchAllTasks, resolveSelfPeerId, upsertTaskState],
  );

  const addChecklistItem = useCallback<TasksContextValue['addChecklistItem']>(async (taskId, payload, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.addChecklistItem(taskId, payload, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [resolveSelfPeerId, upsertTaskState]);

  const updateChecklistItem = useCallback<TasksContextValue['updateChecklistItem']>(
    async (taskId, itemId, patchBody, nodeId) => {
      const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());

      setSnapshotsByNode((previous) => {
        const snap = previous[targetNode];
        if (!snap) return previous;
        return {
          ...previous,
          [targetNode]: {
            ...snap,
            tasks: snap.tasks.map((task) => {
              if (task.id !== taskId || !task.checklistItems) return task;
              const nextItems = task.checklistItems.map((item) =>
                item.id === itemId
                  ? {
                      ...item,
                      ...(patchBody.text !== undefined ? { text: patchBody.text } : {}),
                      ...(patchBody.done !== undefined ? { done: patchBody.done } : {}),
                      ...(patchBody.sortOrder !== undefined ? { sortOrder: patchBody.sortOrder } : {}),
                    }
                  : item,
              );
              return {
                ...task,
                checklistItems: nextItems,
                checklist: {
                  done: nextItems.filter((item) => item.done).length,
                  total: nextItems.length,
                },
              };
            }),
          },
        };
      });

      try {
        const data = await readApiJson<{ task: WorkbenchTask }>(
          await api.tasks.updateChecklistItem(taskId, itemId, patchBody, targetNode),
        );
        upsertTaskState(data.task, targetNode);
        return data.task;
      } catch (err) {
        void fetchAllTasks({ silent: true });
        throw err;
      }
    },
    [fetchAllTasks, resolveSelfPeerId, upsertTaskState],
  );

  const deleteChecklistItem = useCallback<TasksContextValue['deleteChecklistItem']>(
    async (taskId, itemId, nodeId) => {
      const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
      const data = await readApiJson<{ task: WorkbenchTask }>(
        await api.tasks.deleteChecklistItem(taskId, itemId, targetNode),
      );
      upsertTaskState(data.task, targetNode);
      return data.task;
    },
    [resolveSelfPeerId, upsertTaskState],
  );

  const addArtifact = useCallback<TasksContextValue['addArtifact']>(async (taskId, payload, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.addArtifact(taskId, payload, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [resolveSelfPeerId, upsertTaskState]);

  const deleteArtifact = useCallback<TasksContextValue['deleteArtifact']>(async (taskId, artifactId, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.deleteArtifact(taskId, artifactId, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [resolveSelfPeerId, upsertTaskState]);

  const deleteTask = useCallback<TasksContextValue['deleteTask']>(async (taskId, nodeId) => {
    const targetNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, resolveSelfPeerId());
    await readApiJson(await api.tasks.remove(taskId, targetNode));
    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode];
      if (!snap) return previous;
      const nextTasks = snap.tasks.filter((item) => item.id !== taskId && item.parentId !== taskId);
      const next = {
        ...previous,
        [targetNode]: { ...snap, tasks: nextTasks },
      };
      snapshotsRef.current = next;
      return next;
    });
    if (selectedTaskId === taskId) {
      setSelectedTaskIdState(null);
    }
  }, [resolveSelfPeerId, selectedTaskId]);

  const registerWorkspaceActions = useCallback((actions: TaskWorkspaceActions) => {
    actionsRef.current = actions;
    return () => {
      if (actionsRef.current === actions) {
        actionsRef.current = DEFAULT_ACTIONS;
      }
    };
  }, []);

  const workspaceActions = useMemo<TaskWorkspaceActions>(() => ({
    openKanban: () => actionsRef.current.openKanban(),
    openQuotaBoard: () => actionsRef.current.openQuotaBoard?.(),
    openPokedexBoard: () => actionsRef.current.openPokedexBoard?.(),
    openNewTerminal: () => actionsRef.current.openNewTerminal?.(),
    openSettings: (tab) => actionsRef.current.openSettings?.(tab),
    openTaskFile: (filePath, nodeId) => actionsRef.current.openTaskFile(filePath, nodeId),
    openTaskSession: (session, preferredRepo, taskId, nodeId) =>
      actionsRef.current.openTaskSession(session, preferredRepo, taskId, nodeId),
    launchTaskTerminal: (options) => actionsRef.current.launchTaskTerminal(options),
    syncSessionTabTitle: (options) => actionsRef.current.syncSessionTabTitle?.(options),
  }), []);

  const isActiveNodeOffline = Boolean(
    isRemoteNode(normalizedActiveNodeId, selfPeerId)
    && (activeSnapshot.isOffline || (activeNode && !isNodeOnline(activeNode))),
  );

  const value = useMemo<TasksContextValue>(() => ({
    tasks: activeSnapshot.tasks,
    localFridayTask,
    activeNodeId: normalizedActiveNodeId,
    focusedNodeId: normalizedFocusedNodeId,
    availableRepos: activeSnapshot.availableRepos,
    workbenchRoot: activeSnapshot.workbenchRoot,
    workbenchProjectId: activeSnapshot.workbenchProjectId,
    isLegacyWorkbench: activeSnapshot.isLegacyWorkbench,
    tasksRoot: activeSnapshot.tasksRoot,
    agentsRoot: activeSnapshot.agentsRoot,
    mountedFolders: activeSnapshot.mountedFolders,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    snapshotsByNode,
    getNodeSnapshot,
    openRepoByName,
    repoGitSummaries: activeSnapshot.repoGitSummaries,
    isLoading: activeSnapshot.isLoading,
    isLoadingArchived,
    includeArchived,
    isActiveNodeOffline,
    error: activeSnapshot.error,
    refreshTasks,
    loadArchivedTasks,
    loadAllArchivedTasks,
    createTask,
    openFolder,
    requestOpenFolderPicker,
    updateTask,
    updateTaskStatus,
    renameSession,
    addChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
    addArtifact,
    deleteArtifact,
    deleteTask,
    workspaceActions,
    registerWorkspaceActions,
  }), [
    activeSnapshot,
    localFridayTask,
    normalizedActiveNodeId,
    normalizedFocusedNodeId,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    snapshotsByNode,
    getNodeSnapshot,
    openRepoByName,
    isLoadingArchived,
    includeArchived,
    isActiveNodeOffline,
    refreshTasks,
    loadArchivedTasks,
    loadAllArchivedTasks,
    createTask,
    openFolder,
    requestOpenFolderPicker,
    updateTask,
    updateTaskStatus,
    renameSession,
    addChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
    addArtifact,
    deleteArtifact,
    deleteTask,
    workspaceActions,
    registerWorkspaceActions,
  ]);

  const globalPickerNodeLabel = useMemo(() => {
    if (!globalFolderPicker) return undefined;
    const matched = nodes.find((n) => normalizePeerId(n.id, resolvedSelfKey) === globalFolderPicker.nodeId);
    if (matched) return matched.displayName?.trim() || matched.name?.trim() || matched.id;
    return isLocalNode(globalFolderPicker.nodeId, resolvedSelfKey) ? '本机' : globalFolderPicker.nodeId;
  }, [globalFolderPicker, nodes, resolvedSelfKey]);

  return (
    <TasksContext.Provider value={value}>
      {children}
      {globalFolderPicker && (
        <FolderPickerModal
          mode="open-project"
          nodeId={globalFolderPicker.nodeId}
          nodeLabel={nodes.length > 1 ? globalPickerNodeLabel : undefined}
          selfPeerId={resolvedSelfKey}
          initialPath={globalFolderPicker.initialPath}
          onClose={() => setGlobalFolderPicker(null)}
          onConfirm={async ({ folderPath, title }) => {
            await openFolder(
              { folderPath, ...(title ? { title } : {}) },
              globalFolderPicker.nodeId,
            );
          }}
        />
      )}
    </TasksContext.Provider>
  );
}

/** Provides access to local-first synced workbench tasks, per-node snapshots and dockview workspace actions. */
export function useTasks(): TasksContextValue {
  const context = useContext(TasksContext);
  if (!context) {
    throw new Error('useTasks must be used within a TasksProvider');
  }
  return context;
}
