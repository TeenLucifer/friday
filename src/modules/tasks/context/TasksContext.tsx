import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useNodes } from '@/modules/nodes';
import {
  getRepoDisplayLabel,
  normalizeBoardTaskStatus,
  normalizeTaskProjectMemberRecord,
  resolveRepoPath,
  type BoardTaskStatus,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { ApiRequestError, api, fetchDeduplicatedGitStatus, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import {
  COORDINATOR_TASK_ID,
  fromTargetNodePerspective,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
  normalizePathKey,
  toTargetNodePerspective,
} from '@/shared/nodeRouting';
import type {
  GitStatusResponse,
  LLMProvider,
  SettingsMainTab,
  WorkbenchRepoInfo,
  WorkbenchTask,
  WorkbenchTaskPriority,
  WorkbenchTaskSessionBinding,
  WorkbenchTaskStatus,
  WorkbenchTasksPayload,
} from '@/shared/types';

export type TaskRepoDrawerTarget = {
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

type TasksContextValue = {
  tasks: WorkbenchTask[];
  localFridayTask: WorkbenchTask | null;
  activeNodeId: string;
  focusedNodeId: string;
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  workbenchProjectId: string | null;
  selectedTaskId: string | null;
  setSelectedTaskId: (taskId: string | null) => void;
  setFocusedTask: (taskId: string | null, nodeId?: string) => void;
  snapshotsByNode: Record<string, NodeTaskSnapshot>;
  getNodeSnapshot: (nodeId?: string | null) => NodeTaskSnapshot;
  activeRepoDrawer: TaskRepoDrawerTarget | null;
  openRepoDrawer: (target: TaskRepoDrawerTarget | null) => void;
  toggleRepoDrawer: (target: TaskRepoDrawerTarget) => void;
  toggleRepoByName: (repoName: string, nodeId?: string) => void;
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
  repoGitSummaries: {},
  isLoading: true,
  error: null,
  isOffline: false,
};

const TasksContext = createContext<TasksContextValue | null>(null);

const SELECTED_TASK_STORAGE_KEY = 'cloudcli.selected-task-id';
const MISSING_TASK_REFRESH_COOLDOWN_MS = 10_000;

function normalizeWorkbenchTaskStatus(status: unknown): WorkbenchTaskStatus {
  // Preserve all 5 FRIDAY 2.0 statuses (`todo` | `in_progress` | `in_review` | `done` | `archived`) at runtime.
  return normalizeBoardTaskStatus(status) as WorkbenchTaskStatus;
}

function normalizeWorkbenchTask(task: WorkbenchTask, sourceNodeId?: string): WorkbenchTask {
  const safeStatus = normalizeWorkbenchTaskStatus(task.status);
  const normalizedSource = sourceNodeId ? normalizeNodeId(sourceNodeId) : null;
  const rawTask = task as WorkbenchTask & {
    nodeId?: string | null;
    assigneeAgentId?: string | null;
    assigneeNodeId?: string | null;
    members?: TaskProjectMemberRecord[];
  };

  let changed = task.status !== safeStatus;
  let nextNodeId = rawTask.nodeId;
  if (normalizedSource && isRemoteNodeId(normalizedSource)) {
    // Remote proxy payloads report `nodeId: "local"` from the remote host's own perspective; rewrite to viewer perspective.
    if (nextNodeId !== normalizedSource) {
      nextNodeId = normalizedSource;
      changed = true;
    }
  } else if (normalizedSource && rawTask.nodeId !== undefined && normalizeNodeId(rawTask.nodeId) !== normalizedSource) {
    nextNodeId = normalizedSource;
    changed = true;
  }

  let nextMembers = rawTask.members;
  if (normalizedSource && isRemoteNodeId(normalizedSource) && Array.isArray(rawTask.members)) {
    nextMembers = rawTask.members.map((member) => normalizeTaskProjectMemberRecord(member, normalizedSource));
    changed = true;
  }

  let nextAssigneeNodeId = rawTask.assigneeNodeId;
  if (normalizedSource && isRemoteNodeId(normalizedSource)) {
    if (typeof rawTask.assigneeNodeId === 'string' && rawTask.assigneeNodeId.trim()) {
      const translated = fromTargetNodePerspective(rawTask.assigneeNodeId, normalizedSource);
      if (translated !== rawTask.assigneeNodeId) {
        nextAssigneeNodeId = translated;
        changed = true;
      }
    } else if (rawTask.assigneeAgentId?.trim()) {
      nextAssigneeNodeId = normalizedSource;
      changed = true;
    }
  }

  if (!changed) return task;
  return {
    ...task,
    status: safeStatus,
    ...(nextNodeId !== undefined ? { nodeId: nextNodeId } : {}),
    ...(nextMembers !== undefined ? { members: nextMembers } : {}),
    ...(nextAssigneeNodeId !== undefined ? { assigneeNodeId: nextAssigneeNodeId } : {}),
  } as WorkbenchTask;
}

function readStoredTaskId(): string | null {
  try {
    return localStorage.getItem(SELECTED_TASK_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function isOfflineApiError(err: unknown): boolean {
  if (err instanceof ApiRequestError) {
    return err.status === 502 || err.status === 503 || err.status === 504
      || err.code === 'NODE_UNREACHABLE'
      || err.code === 'NODE_TIMEOUT';
  }
  return err instanceof TypeError;
}

/** Provides live workbench tasks (local + Hub-proxied remote nodes), CRUD mutations and dockview workspace actions. */
export function TasksProvider({ children }: { children: ReactNode }) {
  const { subscribe } = useWebSocket();
  const { nodes = [], activeNodeId, activeNode } = useNodes();

  const [snapshotsByNode, setSnapshotsByNode] = useState<Record<string, NodeTaskSnapshot>>({
    [LOCAL_NODE_ID]: EMPTY_SNAPSHOT,
  });
  const [selectedTaskId, setSelectedTaskIdState] = useState<string | null>(readStoredTaskId);
  const [focusedNodeId, setFocusedNodeId] = useState<string>(activeNodeId);
  const [activeRepoDrawer, setActiveRepoDrawer] = useState<TaskRepoDrawerTarget | null>(null);
  const [includeArchivedByNode, setIncludeArchivedByNode] = useState<Record<string, boolean>>({});
  const [isLoadingArchived, setIsLoadingArchived] = useState(false);

  const actionsRef = useRef<TaskWorkspaceActions>(DEFAULT_ACTIONS);
  const nodesRef = useRef(nodes);
  const snapshotsRef = useRef(snapshotsByNode);
  const activeNodeIdRef = useRef(activeNodeId);
  const focusedNodeIdRef = useRef(focusedNodeId);
  const includeArchivedByNodeRef = useRef(includeArchivedByNode);
  const fetchSeqByNodeRef = useRef(new Map<string, number>());
  const prevNodeStatusRef = useRef(new Map<string, string>());
  const missingTaskFetchAtRef = useRef(new Map<string, number>());
  const hasBootstrappedLocalRef = useRef(false);

  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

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
    includeArchivedByNodeRef.current = includeArchivedByNode;
  }, [includeArchivedByNode]);

  const getNodeSnapshot = useCallback((nodeId?: string | null): NodeTaskSnapshot => {
    const key = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    return snapshotsByNode[key] ?? EMPTY_SNAPSHOT;
  }, [snapshotsByNode]);

  const openRepoDrawer = useCallback((target: TaskRepoDrawerTarget | null) => {
    setActiveRepoDrawer(target ? { ...target, nodeId: normalizeNodeId(target.nodeId) } : null);
  }, []);

  const toggleRepoDrawer = useCallback((target: TaskRepoDrawerTarget) => {
    const normalizedTarget: TaskRepoDrawerTarget = {
      ...target,
      nodeId: normalizeNodeId(target.nodeId),
    };
    setActiveRepoDrawer((current) => (
      current
        && normalizeNodeId(current.nodeId) === normalizedTarget.nodeId
        && normalizePathKey(current.path) === normalizePathKey(normalizedTarget.path)
        ? null
        : normalizedTarget
    ));
  }, []);

  const toggleRepoByName = useCallback((repoName: string, nodeId?: string) => {
    const trimmed = repoName.trim();
    if (!trimmed) return;
    const targetNodeId = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    const snapshot = snapshotsRef.current[targetNodeId] ?? EMPTY_SNAPSHOT;
    const targetPath = resolveRepoPath(trimmed, snapshot.availableRepos, snapshot.workbenchRoot);
    if (!targetPath) return;
    const matched = snapshot.availableRepos.find((repo) => repo.name.toLowerCase() === trimmed.toLowerCase());
    const displayName = matched?.name ?? getRepoDisplayLabel(trimmed);
    toggleRepoDrawer({ name: displayName, path: targetPath, nodeId: targetNodeId });
  }, [toggleRepoDrawer]);

  const setFocusedTask = useCallback((taskId: string | null, nodeId?: string) => {
    const resolvedNodeId = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    setFocusedNodeId(resolvedNodeId);
    setSelectedTaskIdState(taskId);
    try {
      if (taskId) localStorage.setItem(SELECTED_TASK_STORAGE_KEY, taskId);
      else localStorage.removeItem(SELECTED_TASK_STORAGE_KEY);
    } catch {
      // Selection still works in memory when storage is unavailable.
    }
  }, []);

  const setSelectedTaskId = useCallback((taskId: string | null) => {
    setFocusedTask(taskId, activeNodeIdRef.current);
  }, [setFocusedTask]);

  const fetchTasksForNode = useCallback(async (
    targetNodeId: string,
    options?: { includeArchived?: boolean; silent?: boolean },
  ) => {
    const normalizedNode = normalizeNodeId(targetNodeId);
    const requestSeq = (fetchSeqByNodeRef.current.get(normalizedNode) ?? 0) + 1;
    fetchSeqByNodeRef.current.set(normalizedNode, requestSeq);
    const shouldIncludeArchived = options?.includeArchived ?? Boolean(includeArchivedByNodeRef.current[normalizedNode]);
    const silent = Boolean(options?.silent);
    const previousSnap = snapshotsRef.current[normalizedNode];
    const nextIsLoading = silent ? false : !(previousSnap?.tasks.length);
    const loadingSnap: NodeTaskSnapshot = {
      ...(previousSnap ?? EMPTY_SNAPSHOT),
      isLoading: nextIsLoading,
    };
    snapshotsRef.current = {
      ...snapshotsRef.current,
      [normalizedNode]: loadingSnap,
    };
    setSnapshotsByNode((previous) => ({
      ...previous,
      [normalizedNode]: {
        ...(previous[normalizedNode] ?? EMPTY_SNAPSHOT),
        isLoading: silent ? false : !(previous[normalizedNode]?.tasks.length),
      },
    }));

    try {
      const response = shouldIncludeArchived
        ? await api.tasks.list(normalizedNode, { includeArchived: true })
        : await api.tasks.list(normalizedNode);
      const payload = await readApiJson<WorkbenchTasksPayload>(response);
      if (fetchSeqByNodeRef.current.get(normalizedNode) !== requestSeq) {
        return;
      }
      // Peer coordinator architecture: keep every node's own _friday task intact.
      const normalizedTasks = payload.tasks.map((item) => normalizeWorkbenchTask(item, normalizedNode));

      const nextNodeSnapshot: NodeTaskSnapshot = {
        tasks: normalizedTasks,
        availableRepos: payload.availableRepos,
        workbenchRoot: payload.workbenchRoot,
        workbenchProjectId: payload.workbenchProjectId,
        repoGitSummaries: snapshotsRef.current[normalizedNode]?.repoGitSummaries ?? {},
        isLoading: false,
        error: null,
        isOffline: false,
      };
      snapshotsRef.current = {
        ...snapshotsRef.current,
        [normalizedNode]: nextNodeSnapshot,
      };
      setSnapshotsByNode((previous) => ({
        ...previous,
        [normalizedNode]: {
          ...nextNodeSnapshot,
          repoGitSummaries: previous[normalizedNode]?.repoGitSummaries ?? nextNodeSnapshot.repoGitSummaries,
        },
      }));

      if (normalizedNode === activeNodeIdRef.current) {
        setSelectedTaskIdState((current) => {
          if (current === COORDINATOR_TASK_ID) return current;
          if (current && normalizedTasks.some((task) => task.id === current)) return current;
          return normalizedTasks[0]?.id ?? null;
        });
      }
    } catch (err) {
      if (fetchSeqByNodeRef.current.get(normalizedNode) !== requestSeq) {
        return;
      }
      const offline = isRemoteNodeId(normalizedNode) && isOfflineApiError(err);
      const message = err instanceof Error ? err.message : 'Failed to load tasks';
      snapshotsRef.current = {
        ...snapshotsRef.current,
        [normalizedNode]: {
          ...(snapshotsRef.current[normalizedNode] ?? EMPTY_SNAPSHOT),
          isLoading: false,
          error: message,
          isOffline: offline,
        },
      };
      setSnapshotsByNode((previous) => ({
        ...previous,
        [normalizedNode]: {
          ...(previous[normalizedNode] ?? EMPTY_SNAPSHOT),
          isLoading: false,
          error: message,
          isOffline: offline,
        },
      }));
    }
  }, []);

  const refreshTasks = useCallback(async (nodeId?: string) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    await fetchTasksForNode(targetNode);
  }, [fetchTasksForNode]);

  const loadArchivedTasks = useCallback(async (nodeId?: string) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    includeArchivedByNodeRef.current = {
      ...includeArchivedByNodeRef.current,
      [targetNode]: true,
    };
    setIncludeArchivedByNode((prev) => (prev[targetNode] ? prev : { ...prev, [targetNode]: true }));
    setIsLoadingArchived(true);
    try {
      await fetchTasksForNode(targetNode, { includeArchived: true });
    } finally {
      setIsLoadingArchived(false);
    }
  }, [fetchTasksForNode]);

  const loadAllArchivedTasks = useCallback(async () => {
    const targetNodeIds = new Set<string>([LOCAL_NODE_ID]);
    for (const node of nodesRef.current) {
      if (node.status === 'online') {
        targetNodeIds.add(normalizeNodeId(node.id));
      }
    }
    const onlineNodeIds = Array.from(targetNodeIds);
    const nextIncludePatch: Record<string, boolean> = {};
    for (const nid of onlineNodeIds) {
      nextIncludePatch[nid] = true;
    }
    includeArchivedByNodeRef.current = {
      ...includeArchivedByNodeRef.current,
      ...nextIncludePatch,
    };
    setIncludeArchivedByNode((prev) => {
      const needsUpdate = onlineNodeIds.some((nid) => !prev[nid]);
      return needsUpdate ? { ...prev, ...nextIncludePatch } : prev;
    });
    setIsLoadingArchived(true);
    try {
      await Promise.all(
        onlineNodeIds.map((nid) => fetchTasksForNode(nid, { includeArchived: true })),
      );
    } finally {
      setIsLoadingArchived(false);
    }
  }, [fetchTasksForNode]);

  // Load local tasks once on mount (for pinned _friday) and active node tasks without double-fetching local.
  useEffect(() => {
    setFocusedNodeId(activeNodeId);
    if (!hasBootstrappedLocalRef.current) {
      hasBootstrappedLocalRef.current = true;
      void fetchTasksForNode(LOCAL_NODE_ID);
      if (activeNodeId !== LOCAL_NODE_ID) {
        void fetchTasksForNode(activeNodeId);
      }
      return;
    }
    void fetchTasksForNode(activeNodeId);
  }, [activeNodeId, fetchTasksForNode]);

  // Track remote node online/offline transitions:
  // - Hot online (offline -> online): unconditionally re-fetch tasks silently (never blocked by prior fetchSeq).
  // - Cold online (first time seen online): preload snapshot if not yet loaded.
  // - Hot offline (online -> offline): immediately mark snapshot offline (stopping 15s Git polling) and
  //   fall back focusedNodeId to LOCAL_NODE_ID when focused on the disconnected machine.
  useEffect(() => {
    const normalizedActive = normalizeNodeId(activeNodeId);
    const currentRemoteIds = new Set<string>();
    const newlyOfflineIds: string[] = [];

    for (const node of nodes) {
      const nid = normalizeNodeId(node.id);
      if (nid === LOCAL_NODE_ID || node.isLocal) continue;
      currentRemoteIds.add(nid);

      const prevStatus = prevNodeStatusRef.current.get(nid);
      const nextStatus = node.status ?? 'offline';
      prevNodeStatusRef.current.set(nid, nextStatus);

      if (nextStatus === 'online') {
        const transitionedToOnline = prevStatus !== undefined && prevStatus !== 'online';
        const existing = snapshotsRef.current[nid];
        if (transitionedToOnline) {
          void fetchTasksForNode(nid, { silent: true });
        } else if (nid !== normalizedActive && (!existing || existing.isOffline)) {
          if (!existing && fetchSeqByNodeRef.current.has(nid)) {
            continue;
          }
          void fetchTasksForNode(nid, { silent: Boolean(existing) });
        }
      } else {
        const existing = snapshotsRef.current[nid];
        if (existing && !existing.isOffline) {
          newlyOfflineIds.push(nid);
        } else if (prevStatus === 'online') {
          newlyOfflineIds.push(nid);
        }
        if (normalizeNodeId(focusedNodeIdRef.current) === nid) {
          focusedNodeIdRef.current = LOCAL_NODE_ID;
          setFocusedNodeId(LOCAL_NODE_ID);
        }
      }
    }

    const removedRemoteIds: string[] = [];
    for (const trackedId of Array.from(prevNodeStatusRef.current.keys())) {
      if (!currentRemoteIds.has(trackedId)) {
        prevNodeStatusRef.current.delete(trackedId);
        removedRemoteIds.push(trackedId);
        if (normalizeNodeId(focusedNodeIdRef.current) === trackedId) {
          focusedNodeIdRef.current = LOCAL_NODE_ID;
          setFocusedNodeId(LOCAL_NODE_ID);
        }
      }
    }

    const closedDrawerNodeIds = new Set([...newlyOfflineIds, ...removedRemoteIds]);
    if (closedDrawerNodeIds.size > 0) {
      setActiveRepoDrawer((current) =>
        current && closedDrawerNodeIds.has(normalizeNodeId(current.nodeId)) ? null : current,
      );
    }

    if (newlyOfflineIds.length > 0) {
      const nextSnapshotsRef = { ...snapshotsRef.current };
      let mutated = false;
      for (const nid of newlyOfflineIds) {
        const snap = nextSnapshotsRef[nid];
        if (snap && !snap.isOffline) {
          nextSnapshotsRef[nid] = { ...snap, isOffline: true, isLoading: false };
          mutated = true;
        }
      }
      if (mutated) {
        snapshotsRef.current = nextSnapshotsRef;
        setSnapshotsByNode((previous) => {
          let changed = false;
          const next = { ...previous };
          for (const nid of newlyOfflineIds) {
            const snap = next[nid];
            if (snap && !snap.isOffline) {
              next[nid] = { ...snap, isOffline: true, isLoading: false };
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      }
    }
  }, [activeNodeId, fetchTasksForNode, nodes]);

  // Hydrate cross-node focused snapshots on demand (e.g. opening a Win project group while activeNodeId stays on Mac)
  // and refresh remote snapshots once when focusing a newly created remote taskId absent from the cached task list.
  useEffect(() => {
    const normalizedFocused = normalizeNodeId(focusedNodeId);
    if (normalizedFocused === LOCAL_NODE_ID) {
      return;
    }

    const existing = snapshotsRef.current[normalizedFocused];
    if (existing?.isLoading) {
      return;
    }

    const trimmedTaskId = selectedTaskId?.trim() || '';
    const focusKey = trimmedTaskId ? `${normalizedFocused}:${trimmedTaskId}` : null;
    const hasColdCache = !existing || (existing.tasks.length === 0 && !existing.workbenchProjectId);

    if (hasColdCache) {
      if (normalizedFocused === normalizeNodeId(activeNodeId)) {
        return;
      }
      if (focusKey) {
        missingTaskFetchAtRef.current.set(focusKey, Date.now());
      }
      void fetchTasksForNode(normalizedFocused);
      return;
    }

    if (!trimmedTaskId || !focusKey) {
      return;
    }

    if (existing.tasks.some((task) => task.id === trimmedTaskId)) {
      missingTaskFetchAtRef.current.delete(focusKey);
      return;
    }

    const now = Date.now();
    const lastAttemptAt = missingTaskFetchAtRef.current.get(focusKey) ?? 0;
    if (now - lastAttemptAt < MISSING_TASK_REFRESH_COOLDOWN_MS) {
      return;
    }

    missingTaskFetchAtRef.current.set(focusKey, now);
    void fetchTasksForNode(normalizedFocused);
  }, [activeNodeId, fetchTasksForNode, focusedNodeId, selectedTaskId]);

  // Local WebSocket live updates refresh local tasks and propagate new local session titles.
  useEffect(() => {
    return subscribe((message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      const event = message as Record<string, unknown>;
      if (event.type === 'tasks_updated') {
        const rawNodeId = typeof event.nodeId === 'string' && event.nodeId.trim()
          ? normalizeNodeId(event.nodeId)
          : LOCAL_NODE_ID;
        void fetchTasksForNode(rawNodeId, { silent: isRemoteNodeId(rawNodeId) });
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
        const currentLocalSnap = snapshotsRef.current[LOCAL_NODE_ID];
        if (!currentLocalSnap) return;
        const hasUpdatableSession = currentLocalSnap.tasks.some((task) =>
          task.sessions.some((s) => ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary),
        );
        if (!hasUpdatableSession) return;
        const updateLocalTasks = (tasksList: WorkbenchTask[]) =>
          tasksList.map((task) => {
            if (!task.sessions.some((s) => ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary)) {
              return task;
            }
            return {
              ...task,
              sessions: task.sessions.map((s) =>
                ids.has(s.id) && isPlaceholderLabel(s.label) && s.label !== summary
                  ? { ...s, label: summary }
                  : s,
              ),
            };
          });
        snapshotsRef.current = {
          ...snapshotsRef.current,
          [LOCAL_NODE_ID]: {
            ...currentLocalSnap,
            tasks: updateLocalTasks(currentLocalSnap.tasks),
          },
        };
        setSnapshotsByNode((previous) => {
          const localSnap = previous[LOCAL_NODE_ID];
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
          return {
            ...previous,
            [LOCAL_NODE_ID]: { ...localSnap, tasks: nextTasks },
          };
        });
      }
    });
  }, [fetchTasksForNode, subscribe]);

  // Cross-node task live updates relayed from `/ws/group` via `window` custom event `friday:tasks-updated`.
  useEffect(() => {
    const handleCrossNodeTasksUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ nodeId?: string } | undefined>).detail;
      const rawNodeId = typeof detail?.nodeId === 'string' ? detail.nodeId.trim() : '';
      if (rawNodeId) {
        const targetNode = normalizeNodeId(rawNodeId);
        if (!isRemoteNodeId(targetNode)) {
          void fetchTasksForNode(LOCAL_NODE_ID, { silent: true });
          return;
        }
        const peer = nodesRef.current.find((n) => normalizeNodeId(n.id) === targetNode);
        if (!peer || peer.status === 'online') {
          void fetchTasksForNode(targetNode, { silent: true });
        }
        return;
      }

      void fetchTasksForNode(LOCAL_NODE_ID, { silent: true });
      for (const node of nodesRef.current) {
        const nid = normalizeNodeId(node.id);
        if (isRemoteNodeId(nid) && node.status === 'online') {
          void fetchTasksForNode(nid, { silent: true });
        }
      }
    };
    window.addEventListener('friday:tasks-updated', handleCrossNodeTasksUpdated);
    return () => window.removeEventListener('friday:tasks-updated', handleCrossNodeTasksUpdated);
  }, [fetchTasksForNode]);

  const activeSnapshot = snapshotsByNode[activeNodeId] ?? EMPTY_SNAPSHOT;
  const localSnapshot = snapshotsByNode[LOCAL_NODE_ID] ?? EMPTY_SNAPSHOT;
  const normalizedFocusedNodeId = normalizeNodeId(focusedNodeId);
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
    if (!isRemoteNodeId(normalizedFocusedNodeId)) return false;
    const node = nodes.find((item) => normalizeNodeId(item.id) === normalizedFocusedNodeId);
    return Boolean(node && !node.isLocal && node.status !== 'online');
  }, [nodes, normalizedFocusedNodeId]);

  // Periodically polls lightweight Git status counts for repos referenced by the focused node's tasks.
  useEffect(() => {
    const targetNodeId = normalizedFocusedNodeId;
    const wbProjectId = focusedSnapshot.workbenchProjectId;
    const wbRoot = focusedSnapshot.workbenchRoot;
    const availRepos = focusedSnapshot.availableRepos;
    if (!wbProjectId || !focusedLinkedRepoKey || focusedSnapshot.isOffline || isFocusedNodeOfflineByRegistry) return;
    let disposed = false;
    let lastFocusFetchAt = 0;
    const FOCUS_COOLDOWN_MS = 3_000;
    const repoNames = focusedLinkedRepoKey.split('\n').filter(Boolean);

    const fetchCounts = async () => {
      const updates: Record<string, RepoGitSummary> = {};
      await Promise.all(
        repoNames.map(async (repoName) => {
          const repoPath = resolveRepoPath(repoName, availRepos, wbRoot);
          if (!repoPath) return;
          try {
            const status = await fetchDeduplicatedGitStatus(wbProjectId, repoPath, targetNodeId, {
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
    focusedSnapshot.workbenchProjectId,
    focusedSnapshot.workbenchRoot,
    isFocusedNodeOfflineByRegistry,
    normalizedFocusedNodeId,
  ]);

  const upsertTaskState = useCallback((updated: WorkbenchTask, nodeId: string) => {
    const targetNode = normalizeNodeId(nodeId);
    const normalized = normalizeWorkbenchTask(updated, targetNode);
    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode] ?? EMPTY_SNAPSHOT;
      const exists = snap.tasks.some((item) => item.id === normalized.id);
      const nextTasks = exists
        ? snap.tasks.map((item) => (item.id === normalized.id ? normalized : item))
        : [normalized, ...snap.tasks];
      return {
        ...previous,
        [targetNode]: { ...snap, tasks: nextTasks },
      };
    });
  }, []);

  const createTask = useCallback<TasksContextValue['createTask']>(async (input, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    const outboundAssigneeNodeId =
      input.assigneeAgentId === null
        ? null
        : input.assigneeNodeId?.trim()
          ? toTargetNodePerspective(input.assigneeNodeId, targetNode)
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
  }, [setFocusedTask, upsertTaskState]);

  const updateTask = useCallback<TasksContextValue['updateTask']>(async (taskId, patch, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);

    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode];
      if (!snap) return previous;
      return {
        ...previous,
        [targetNode]: {
          ...snap,
          tasks: snap.tasks.map((item) => {
            if (item.id !== taskId) return item;
            const next: WorkbenchTask & { assigneeAgentId?: string | null; assigneeNodeId?: string | null } = {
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
            ? toTargetNodePerspective(patch.assigneeNodeId, targetNode)
            : patch.assigneeNodeId;
      const apiPatch = {
        ...patch,
        ...(outboundAssigneeNodeId !== undefined ? { assigneeNodeId: outboundAssigneeNodeId } : {}),
      } as Parameters<typeof api.tasks.update>[1];
      const data = await readApiJson<{ task: WorkbenchTask }>(await api.tasks.update(taskId, apiPatch, targetNode));
      const normalized = normalizeWorkbenchTask(data.task, targetNode);
      upsertTaskState(normalized, targetNode);
      return normalized;
    } catch (err) {
      void fetchTasksForNode(targetNode);
      throw err;
    }
  }, [fetchTasksForNode, upsertTaskState]);

  const updateTaskStatus = useCallback<TasksContextValue['updateTaskStatus']>(
    async (taskId, status, nodeId) => updateTask(taskId, { status }, nodeId),
    [updateTask],
  );

  const renameSession = useCallback<TasksContextValue['renameSession']>(
    async (taskId, sessionId, label, provider, nodeId) => {
      const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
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
        void fetchTasksForNode(targetNode);
        throw err;
      }
    },
    [fetchTasksForNode, upsertTaskState],
  );

  const addChecklistItem = useCallback<TasksContextValue['addChecklistItem']>(async (taskId, payload, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.addChecklistItem(taskId, payload, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [upsertTaskState]);

  const updateChecklistItem = useCallback<TasksContextValue['updateChecklistItem']>(
    async (taskId, itemId, patchBody, nodeId) => {
      const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);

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
        void fetchTasksForNode(targetNode);
        throw err;
      }
    },
    [fetchTasksForNode, upsertTaskState],
  );

  const deleteChecklistItem = useCallback<TasksContextValue['deleteChecklistItem']>(
    async (taskId, itemId, nodeId) => {
      const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
      const data = await readApiJson<{ task: WorkbenchTask }>(
        await api.tasks.deleteChecklistItem(taskId, itemId, targetNode),
      );
      upsertTaskState(data.task, targetNode);
      return data.task;
    },
    [upsertTaskState],
  );

  const addArtifact = useCallback<TasksContextValue['addArtifact']>(async (taskId, payload, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.addArtifact(taskId, payload, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [upsertTaskState]);

  const deleteArtifact = useCallback<TasksContextValue['deleteArtifact']>(async (taskId, artifactId, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    const data = await readApiJson<{ task: WorkbenchTask }>(
      await api.tasks.deleteArtifact(taskId, artifactId, targetNode),
    );
    upsertTaskState(data.task, targetNode);
    return data.task;
  }, [upsertTaskState]);

  const deleteTask = useCallback<TasksContextValue['deleteTask']>(async (taskId, nodeId) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
    await readApiJson(await api.tasks.remove(taskId, targetNode));
    setSnapshotsByNode((previous) => {
      const snap = previous[targetNode];
      if (!snap) return previous;
      return {
        ...previous,
        [targetNode]: {
          ...snap,
          tasks: snap.tasks.filter((item) => item.id !== taskId),
        },
      };
    });
    setSelectedTaskIdState((current) => (current === taskId ? null : current));
  }, []);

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

  const isActiveNodeOffline = isRemoteNodeId(activeNodeId)
    && (activeSnapshot.isOffline || (activeNode.status === 'offline' && Boolean(activeSnapshot.error)));

  const value = useMemo<TasksContextValue>(() => ({
    tasks: activeSnapshot.tasks,
    localFridayTask,
    activeNodeId,
    focusedNodeId,
    availableRepos: activeSnapshot.availableRepos,
    workbenchRoot: activeSnapshot.workbenchRoot,
    workbenchProjectId: activeSnapshot.workbenchProjectId,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    snapshotsByNode,
    getNodeSnapshot,
    activeRepoDrawer,
    openRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    repoGitSummaries: activeSnapshot.repoGitSummaries,
    isLoading: activeSnapshot.isLoading,
    isLoadingArchived,
    includeArchived: Boolean(includeArchivedByNode[activeNodeId]),
    isActiveNodeOffline,
    error: activeSnapshot.error,
    refreshTasks,
    loadArchivedTasks,
    loadAllArchivedTasks,
    createTask,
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
    activeSnapshot.tasks,
    localFridayTask,
    activeNodeId,
    focusedNodeId,
    activeSnapshot.availableRepos,
    activeSnapshot.workbenchRoot,
    activeSnapshot.workbenchProjectId,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    snapshotsByNode,
    getNodeSnapshot,
    activeRepoDrawer,
    openRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    activeSnapshot.repoGitSummaries,
    activeSnapshot.isLoading,
    isLoadingArchived,
    includeArchivedByNode,
    isActiveNodeOffline,
    activeSnapshot.error,
    refreshTasks,
    loadArchivedTasks,
    loadAllArchivedTasks,
    createTask,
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

  return <TasksContext.Provider value={value}>{children}</TasksContext.Provider>;
}

/** Used by Sidebar, KanbanBoard and WorkspaceMain to access workbench tasks and task-scoped actions. */
export function useTasks(): TasksContextValue {
  const context = useContext(TasksContext);
  if (!context) {
    throw new Error('useTasks must be used inside TasksProvider');
  }
  return context;
}
