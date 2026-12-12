import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
} from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents';
import {
  PixelBusyMatrix,
  resolveParticipantStatus,
  useGroupChatOptional,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import {
  buildProjectContextMenuItems,
  openProjectGroupChatChannel,
  ProjectActionConfirmModal,
  TaskDetailDrawer,
  TaskFormModal,
  useTasks,
  type BoardTaskStatus,
  type NodeTaskSnapshot,
  type ProjectContextTarget,
  type ProjectPendingConfirmAction,
} from '@/modules/tasks';
import {
  useActiveDockPanel,
  type ActiveDockPanelState,
} from '@/shared/hooks/useActiveDockPanel';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import {
  AppContextMenu,
  PixelKanbanIcon,
  PixelPlusIcon,
  useContextMenu,
} from '@/shared/ui';
import type {
  Project,
  ProjectSession,
  WorkbenchNodeInfo,
  WorkbenchTask,
} from '@/shared/types';

export const SIDEBAR_PROJECT_NODE_EXPANDED_STORAGE_KEY = 'friday.v3.sidebar-project-node-expanded';

function readPersistedProjectNodeExpandedMap(): Record<string, boolean> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SIDEBAR_PROJECT_NODE_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writePersistedProjectNodeExpandedMap(next: Record<string, boolean>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SIDEBAR_PROJECT_NODE_EXPANDED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota, private-mode, or test environment errors.
  }
}

type SidebarTaskListProps = {
  projects: Project[];
  selectedSession: ProjectSession | null;
  activeDockPanel?: ActiveDockPanelState | null;
  searchFilter: string;
  onDeleteSession?: (sessionId: string, sessionTitle: string) => void;
  /** Optional action pinned to the right edge of the bottom footer bar (only rendered when provided). */
  footerRightAction?: ReactNode;
  /** When true, omits the redundant inner "项目 + 看板 + 新建" bar because the desktop drawer header owns it. */
  hideSectionHeader?: boolean;
  /** When true, flows naturally inside the unified Workbench scroll area without capturing full height or nested scrolling. */
  embedded?: boolean;
  /** Incrementing nonce triggered by the desktop drawer header "+ 新建" button to open the create-task modal. */
  createTaskRequestNonce?: number;
};

type TasksContextWithMultiNode = ReturnType<typeof useTasks> & {
  snapshotsByNode?: Record<string, NodeTaskSnapshot>;
  loadAllArchivedTasks?: () => Promise<void>;
};

type NodeTaskTree = {
  topLevelTasks: WorkbenchTask[];
  childrenByParentId: Map<string, WorkbenchTask[]>;
  effectiveParentById: Map<string, string>;
  taskById: Map<string, WorkbenchTask>;
};

type ProjectNodeGroup = {
  nodeId: string;
  label: string;
  isRemote: boolean;
  isOffline: boolean;
  platform?: string;
  isLoading: boolean;
  snapshot: NodeTaskSnapshot;
  tree: NodeTaskTree;
  activeTasks: WorkbenchTask[];
  archivedTasks: WorkbenchTask[];
};

const EMPTY_NODE_SNAPSHOT: NodeTaskSnapshot = {
  tasks: [],
  availableRepos: [],
  workbenchRoot: '',
  workbenchProjectId: null,
  repoGitSummaries: {},
  isLoading: false,
  error: null,
  isOffline: false,
};

const STATUS_LABEL: Record<BoardTaskStatus, string> = {
  todo: '待办',
  in_progress: '进行中',
  in_review: '待验收',
  done: '已完成',
  archived: '已归档',
};

function normalizeTaskStatus(status: unknown): BoardTaskStatus {
  if (status === 'todo') return 'todo';
  if (status === 'in_progress') return 'in_progress';
  if (status === 'in_review') return 'in_review';
  if (status === 'done') return 'done';
  if (status === 'archived') return 'archived';
  return 'in_progress';
}

function buildNodeTaskTree(nodeTasks: WorkbenchTask[]): NodeTaskTree {
  const byId = new Map(nodeTasks.map((task) => [task.id, task]));
  const topLevel: WorkbenchTask[] = [];
  const childrenMap = new Map<string, WorkbenchTask[]>();
  const parentMap = new Map<string, string>();

  for (const task of nodeTasks) {
    const parentCandidate = task.parentId && task.id !== COORDINATOR_TASK_ID ? byId.get(task.parentId) : undefined;
    const validParent = parentCandidate
      && parentCandidate.id !== task.id
      && parentCandidate.id !== COORDINATOR_TASK_ID
      && !parentCandidate.parentId
      ? parentCandidate
      : undefined;

    if (validParent) {
      parentMap.set(task.id, validParent.id);
      const list = childrenMap.get(validParent.id);
      if (list) list.push(task);
      else childrenMap.set(validParent.id, [task]);
    } else {
      topLevel.push(task);
    }
  }

  return {
    topLevelTasks: topLevel,
    childrenByParentId: childrenMap,
    effectiveParentById: parentMap,
    taskById: byId,
  };
}

/** Multi-node collapsible project list aligned 1:1 with SidebarAgentsPanel machine groups. */
export default function SidebarTaskList({
  projects: _projects,
  selectedSession: _selectedSession,
  activeDockPanel: controlledActiveDockPanel,
  searchFilter,
  onDeleteSession: _onDeleteSession,
  footerRightAction,
  hideSectionHeader = false,
  embedded = false,
  createTaskRequestNonce = 0,
}: SidebarTaskListProps) {
  const {
    nodes,
    selfPeerId,
    activeNodeId,
    setActiveNodeId,
  } = useNodes();
  const agentsCtx = useAgentsOptional();
  const groupChat = useGroupChatOptional();
  const tasksContext = useTasks() as TasksContextWithMultiNode;
  const {
    tasks,
    focusedNodeId,
    availableRepos,
    workbenchRoot = '',
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    getNodeSnapshot,
    snapshotsByNode,
    activeRepoDrawer = null,
    openRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    repoGitSummaries = {},
    isLoading,
    isLoadingArchived,
    includeArchived,
    isActiveNodeOffline,
    error: tasksError,
    refreshTasks,
    loadArchivedTasks,
    loadAllArchivedTasks,
    createTask,
    updateTask,
    deleteTask,
    workspaceActions,
  } = tasksContext;
  const busySessionIds = useBusySessionIdSet();
  const normalizedActiveNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const normalizedFocusedNodeId = normalizePeerId(focusedNodeId ?? activeNodeId, selfPeerId);
  const resolvedActiveDockPanel = useActiveDockPanel(controlledActiveDockPanel);

  const activeDockComponent = resolvedActiveDockPanel?.component ?? null;
  const activeTerminalSessionId =
    activeDockComponent === 'terminal' ? (resolvedActiveDockPanel?.sessionId ?? null) : null;
  const activeTerminalNodeId =
    activeDockComponent === 'terminal' ? normalizePeerId(resolvedActiveDockPanel?.nodeId, selfPeerId) : null;

  const isTerminalSessionActive = (sessionId: string, nodeId: string): boolean =>
    Boolean(
      activeTerminalSessionId
      && activeTerminalSessionId === sessionId
      && activeTerminalNodeId === normalizePeerId(nodeId, selfPeerId),
    );

  const resolveSessionAvatarStatus = (
    taskId: string,
    nodeId: string,
    sessionId: string,
  ): ParticipantLiveStatus | null => {
    const normalizedNode = normalizePeerId(nodeId, selfPeerId);
    const isLocal = isLocalNode(normalizedNode, selfPeerId);
    if (isLocal && busySessionIds.has(sessionId)) return 'busy';
    const matchedAgent = (agentsCtx?.agents ?? []).find(
      (agent) =>
        normalizePeerId(agent.nodeId, selfPeerId) === normalizedNode
        && agent.sessionId === sessionId,
    );
    if (matchedAgent?.alive && matchedAgent.busy) return 'busy';
    // When live AgentsContext already confirms a local session is idle (not in busySessionIds and not busy),
    // do not let stale groupChat.members.busy keep spinning while GroupChatContext's debounced refresh is pending.
    if (isLocal && matchedAgent && !matchedAgent.busy) {
      return matchedAgent.alive ? 'idle' : 'offline';
    }
    if (!groupChat?.members) return null;
    return resolveParticipantStatus(
      {
        key: `session:${normalizedNode}:${taskId}:${sessionId}`,
        kind: 'session',
        nodeId: normalizedNode,
        taskId,
        sessionId,
        label: '',
      },
      groupChat.members,
    );
  };

  const isTaskBusyOnNode = (taskId: string, nodeId: string): boolean => {
    const normalizedNode = normalizePeerId(nodeId, selfPeerId);
    // 1. Check bound project members (covers both local and remote agents even when `task.sessions` is empty).
    const projectMembers = agentsCtx?.getProjectMembers(taskId, normalizedNode) ?? [];
    for (const member of projectMembers) {
      const liveAgent = member.agent;
      if (!liveAgent) continue;
      const agentNode = normalizePeerId(liveAgent.nodeId, selfPeerId);
      if (isLocalNode(agentNode, selfPeerId) && liveAgent.sessionId && busySessionIds.has(liveAgent.sessionId)) {
        return true;
      }
      if (liveAgent.alive && liveAgent.busy) {
        return true;
      }
    }
    // 2. Check live group-chat members reported by local & remote nodes for this task.
    if (groupChat?.members) {
      const liveAgents = agentsCtx?.agents ?? [];
      for (const member of groupChat.members) {
        const memberNode = normalizePeerId(member.nodeId, selfPeerId);
        if (
          memberNode === normalizedNode
          && member.taskId === taskId
          && member.alive
          && member.busy
        ) {
          if (isLocalNode(memberNode, selfPeerId) && member.sessionId && !busySessionIds.has(member.sessionId)) {
            const matchedLocalAgent = liveAgents.find(
              (agent) =>
                isLocalNode(normalizePeerId(agent.nodeId, selfPeerId), selfPeerId)
                && agent.sessionId === member.sessionId,
            );
            if (matchedLocalAgent && !matchedLocalAgent.busy) {
              continue;
            }
          }
          return true;
        }
      }
    }
    return false;
  };

  // Controls create/edit task modal opened from the sidebar (optionally prefilled with a parent task ID & target node).
  const [modalState, setModalState] = useState<{
    mode: 'create' | 'edit';
    task?: WorkbenchTask;
    defaultParentId?: string | null;
    nodeId?: string;
  } | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ProjectPendingConfirmAction | null>(null);
  const contextMenu = useContextMenu<ProjectContextTarget>();
  // Persisted per-node expand/collapse state matching SidebarAgentsPanel.
  const [nodeExpandedMap, setNodeExpandedMap] = useState<Record<string, boolean>>(
    readPersistedProjectNodeExpandedMap,
  );
  // Tracks per-node manual expansion of each node's "已归档 (N)" drawer (collapsed by default).
  const [archivedExpandedByNode, setArchivedExpandedByNode] = useState<Record<string, boolean>>({});
  // Tracks the last selected task ID so actively switching to an archived task reveals its node's archive section.
  const [trackedSelectedId, setTrackedSelectedId] = useState<string | null>(selectedTaskId);
  // Controls the right-side TaskDetailDrawer opened when clicking any node's project row.
  const [drawerTarget, setDrawerTarget] = useState<{ taskId: string; nodeId: string } | null>(null);
  // Available Pokémon agents loaded lazily when TaskDetailDrawer opens.
  const [drawerAgents, setDrawerAgents] = useState<ComponentProps<typeof TaskDetailDrawer>['availableAgents']>([]);
  const taskCardRefs = useRef(new Map<string, HTMLDivElement>());
  const prevCreateNonceRef = useRef(createTaskRequestNonce);

  useEffect(() => {
    if (createTaskRequestNonce > prevCreateNonceRef.current) {
      setModalState({ mode: 'create' });
    }
    prevCreateNonceRef.current = createTaskRequestNonce;
  }, [createTaskRequestNonce]);

  useEffect(() => {
    if (!drawerTarget) return;
    let cancelled = false;
    void api.agents
      .list({ scope: 'all' })
      .then((response) => readApiJson<{ agents?: ComponentProps<typeof TaskDetailDrawer>['availableAgents'] }>(response))
      .then((payload) => {
        if (!cancelled && Array.isArray(payload.agents)) {
          setDrawerAgents(payload.agents);
        }
      })
      .catch(() => {
        // Non-fatal in tests or when /api/agents is temporarily unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [drawerTarget]);

  const toggleNodeCollapse = (nodeId: string) => {
    setNodeExpandedMap((prev) => {
      const next = { ...prev, [nodeId]: prev[nodeId] === false };
      writePersistedProjectNodeExpandedMap(next);
      return next;
    });
  };

  const normalizedQuery = searchFilter.trim();
  const hasSearchQuery = normalizedQuery.length > 0;

  const nodesById = useMemo(() => {
    const map = new Map<string, WorkbenchNodeInfo>();
    for (const node of nodes) {
      const nid = normalizePeerId(node.id, selfPeerId);
      if (nid) map.set(nid, node);
    }
    return map;
  }, [nodes, selfPeerId]);

  const nodeGroups = useMemo<ProjectNodeGroup[]>(() => {
    const activeFallbackSnapshot: NodeTaskSnapshot = {
      tasks,
      availableRepos,
      workbenchRoot,
      workbenchProjectId: null,
      repoGitSummaries,
      isLoading,
      error: tasksError,
      isOffline: Boolean(isActiveNodeOffline),
    };

    const resolveSnapshot = (nid: string): NodeTaskSnapshot => {
      const fromMap = snapshotsByNode?.[nid];
      if (fromMap && Array.isArray(fromMap.tasks)) return fromMap;
      if (typeof getNodeSnapshot === 'function') {
        const fromGetter = getNodeSnapshot(nid);
        if (fromGetter && Array.isArray(fromGetter.tasks)) return fromGetter;
      }
      if (nid === normalizedActiveNodeId) {
        return activeFallbackSnapshot;
      }
      return EMPTY_NODE_SNAPSHOT;
    };

    const isOfflineRemoteNode = (nid: string): boolean => {
      if (!isRemoteNode(nid, selfPeerId)) return false;
      const info = nodesById.get(nid);
      if (info && !info.isLocal && info.status !== 'online') return true;
      const snap = resolveSnapshot(nid);
      return Boolean(snap.isOffline);
    };

    const nodeIdSet = new Set<string>();
    for (const node of nodes) {
      const nid = normalizePeerId(node.id, selfPeerId);
      if (nid) {
        nodeIdSet.add(nid);
      }
    }
    if (snapshotsByNode) {
      for (const key of Object.keys(snapshotsByNode)) {
        const nid = normalizePeerId(key, selfPeerId);
        if (nid) {
          nodeIdSet.add(nid);
        }
      }
    }
    if (nodeIdSet.size === 0 && normalizedActiveNodeId) {
      nodeIdSet.add(normalizedActiveNodeId);
    }

    const orderedNodeIds = Array.from(nodeIdSet).sort((a, b) => {
      const aLocal = isLocalNode(a, selfPeerId);
      const bLocal = isLocalNode(b, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      const aOffline = isOfflineRemoteNode(a);
      const bOffline = isOfflineRemoteNode(b);
      if (aOffline !== bOffline) return aOffline ? 1 : -1;
      const labelA = nodesById.get(a)?.displayName?.trim() || a;
      const labelB = nodesById.get(b)?.displayName?.trim() || b;
      return labelA.localeCompare(labelB, 'zh-CN');
    });

    return orderedNodeIds.map((nodeId) => {
      const nodeInfo = nodesById.get(nodeId);
      const isRemote = isRemoteNode(nodeId, selfPeerId);
      const isOffline = isOfflineRemoteNode(nodeId);
      const label = nodeInfo?.displayName?.trim() || (isRemote ? nodeId : '本机');
      const snapshot = resolveSnapshot(nodeId);
      const tree = buildNodeTaskTree(snapshot.tasks);

      const matchesTask = (task: WorkbenchTask): boolean =>
        matchesAnyFuzzyField(
          [
            task.title,
            task.id,
            label,
            ...task.repos,
            ...task.sessions.map((s) => s.label || s.id),
          ],
          normalizedQuery,
        );

      const filteredTopLevel = hasSearchQuery
        ? tree.topLevelTasks.filter((parent) => {
            const children = tree.childrenByParentId.get(parent.id) ?? [];
            return matchesTask(parent) || children.some(matchesTask);
          })
        : tree.topLevelTasks;

      const activeTopLevel = filteredTopLevel.filter(
        (task) => task.id !== COORDINATOR_TASK_ID && normalizeTaskStatus(task.status) !== 'archived',
      );
      const archivedTopLevel = filteredTopLevel.filter(
        (task) => task.id !== COORDINATOR_TASK_ID && normalizeTaskStatus(task.status) === 'archived',
      );

      return {
        nodeId,
        label,
        isRemote,
        isOffline,
        platform: nodeInfo?.platform,
        isLoading: snapshot.isLoading,
        snapshot,
        tree,
        activeTasks: activeTopLevel,
        archivedTasks: archivedTopLevel,
      };
    });
  }, [
    availableRepos,
    getNodeSnapshot,
    hasSearchQuery,
    isActiveNodeOffline,
    isLoading,
    nodes,
    nodesById,
    normalizedActiveNodeId,
    normalizedQuery,
    repoGitSummaries,
    selfPeerId,
    snapshotsByNode,
    tasks,
    tasksError,
    workbenchRoot,
  ]);

  const nodeGroupById = useMemo(
    () => new Map(nodeGroups.map((group) => [group.nodeId, group])),
    [nodeGroups],
  );

  const allArchivedItems = useMemo(
    () =>
      nodeGroups.flatMap((group) =>
        group.archivedTasks.map((task) => ({
          task,
          group,
        })),
      ),
    [nodeGroups],
  );

  const visibleNodeGroups = useMemo(
    () =>
      hasSearchQuery
        ? nodeGroups.filter((group) => group.activeTasks.length > 0 || group.archivedTasks.length > 0)
        : nodeGroups,
    [hasSearchQuery, nodeGroups],
  );

  const activeNodeGroup = nodeGroupById.get(normalizedActiveNodeId) ?? nodeGroups[0];
  const modalNodeGroup =
    (modalState?.nodeId ? nodeGroupById.get(normalizePeerId(modalState.nodeId, selfPeerId)) : undefined)
    ?? activeNodeGroup;
  const parentCandidates = useMemo(
    () => (modalNodeGroup?.tree.topLevelTasks ?? []).filter((task) => task.id !== COORDINATOR_TASK_ID),
    [modalNodeGroup],
  );

  const handleConfirmContextAction = async (action: ProjectPendingConfirmAction) => {
    const targetNode = normalizePeerId(action.nodeId, selfPeerId);
    if (action.kind === 'archive') {
      await updateTask(action.task.id, { status: 'archived' }, targetNode);
      if (drawerTarget?.taskId === action.task.id && drawerTarget?.nodeId === targetNode) {
        setDrawerTarget(null);
      }
      return;
    }
    if (action.kind === 'restore') {
      await updateTask(action.task.id, { status: 'in_progress' }, targetNode);
      return;
    }
    if (typeof deleteTask === 'function') {
      await deleteTask(action.task.id, targetNode);
      if (drawerTarget?.taskId === action.task.id && drawerTarget?.nodeId === targetNode) {
        setDrawerTarget(null);
      }
    }
  };

  const contextMenuItems = useMemo(() => {
    if (!contextMenu.state) return [];
    const target = contextMenu.state.data;
    const targetNode = normalizePeerId(target.nodeId, selfPeerId);
    const nodeInfo = nodesById.get(targetNode);
    const group = nodeGroupById.get(targetNode);
    const isNodeOffline =
      isRemoteNode(targetNode, selfPeerId)
      && ((nodeInfo && !nodeInfo.isLocal && nodeInfo.status !== 'online') || Boolean(group?.snapshot.isOffline));

    const hasCachedGroupChat = Boolean(
      (groupChat?.channels ?? []).some(
        (ch) =>
          ch.projectId === target.task.id
          && normalizePeerId(ch.projectNodeId, selfPeerId) === targetNode,
      ),
    );

    return buildProjectContextMenuItems(target, {
      isNodeOffline,
      canOpenGroupChat: Boolean(groupChat),
      hasCachedGroupChat,
      onOpenGroupChat: async (task, nodeId) => {
        await openProjectGroupChatChannel(groupChat, task.id, nodeId, { isNodeOffline });
      },
      onOpenDetail: (task, nodeId) => {
        if (nodeId !== normalizedActiveNodeId) {
          setActiveNodeId(nodeId);
        }
        selectTaskOnNode(task.id, nodeId);
        workspaceActions.openKanban();
        setDrawerTarget({ taskId: task.id, nodeId });
      },
      onOpenDirectory: (task, nodeId) => {
        if (!task.taskDir) return;
        const openDir = openRepoDrawer ?? toggleRepoDrawer;
        openDir?.({
          name: task.title,
          path: task.taskDir,
          ...(isRemoteNode(nodeId, selfPeerId) ? { nodeId } : {}),
        });
      },
      onEditProject: (task, nodeId) => {
        setModalState({ mode: 'edit', task, nodeId });
      },
      onCreateSubtask: (task, nodeId) => {
        setModalState({ mode: 'create', defaultParentId: task.id, nodeId });
      },
      onRequestArchive: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'archive', task, nodeId });
      },
      onRequestRestore: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'restore', task, nodeId });
      },
      onRequestDelete: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'delete', task, nodeId });
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextMenu.state, groupChat, nodeGroupById, nodesById, normalizedActiveNodeId, openRepoDrawer, toggleRepoDrawer, workspaceActions]);

  if (trackedSelectedId !== selectedTaskId) {
    setTrackedSelectedId(selectedTaskId);
    if (selectedTaskId) {
      for (const group of nodeGroups) {
        const newlySelected = group.tree.taskById.get(selectedTaskId);
        if (!newlySelected || newlySelected.id === COORDINATOR_TASK_ID) continue;
        const parentId = group.tree.effectiveParentById.get(newlySelected.id);
        const parentTask = parentId ? group.tree.taskById.get(parentId) : undefined;
        const targetTask = parentTask ?? newlySelected;
        if (normalizeTaskStatus(targetTask.status) === 'archived') {
          setArchivedExpandedByNode((prev) => (prev[group.nodeId] ? prev : { ...prev, [group.nodeId]: true }));
          if (nodeExpandedMap[group.nodeId] === false) {
            setNodeExpandedMap((prev) => {
              const next = { ...prev, [group.nodeId]: true };
              writePersistedProjectNodeExpandedMap(next);
              return next;
            });
          }
          break;
        }
      }
    }
  }

  useEffect(() => {
    if (!selectedTaskId) return;
    const key = `${normalizedFocusedNodeId}:${selectedTaskId}`;
    const cardEl = taskCardRefs.current.get(key) ?? taskCardRefs.current.get(selectedTaskId);
    cardEl?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [archivedExpandedByNode, normalizedFocusedNodeId, selectedTaskId]);

  const selectTaskOnNode = (taskId: string, nodeId?: string) => {
    const targetNode = normalizePeerId(nodeId ?? normalizedActiveNodeId, selfPeerId);
    if (setFocusedTask) {
      setFocusedTask(taskId, targetNode);
    } else {
      setSelectedTaskId(taskId);
    }
  };

  const handleToggleNodeArchived = (nodeId: string) => {
    const nextOpen = !archivedExpandedByNode[nodeId];
    setArchivedExpandedByNode((prev) => ({ ...prev, [nodeId]: nextOpen }));
    if (!nextOpen || includeArchived) return;
    if (typeof loadAllArchivedTasks === 'function') {
      void loadAllArchivedTasks();
    } else if (typeof loadArchivedTasks === 'function') {
      void loadArchivedTasks(nodeId);
    }
  };

  const renderTaskCard = (
    task: WorkbenchTask,
    group: ProjectNodeGroup,
    options?: { showNodeBadge?: boolean },
  ) => {
    const cardNodeId = group.nodeId;
    const safeStatus = normalizeTaskStatus(task.status);
    const allSubtasks = group.tree.childrenByParentId.get(task.id) ?? [];
    const hasActiveTaskSession =
      task.sessions.some((s) => isTerminalSessionActive(s.id, cardNodeId))
      || allSubtasks.some((child) => child.sessions.some((s) => isTerminalSessionActive(s.id, cardNodeId)));
    const isSelected =
      (drawerTarget?.taskId === task.id && drawerTarget?.nodeId === cardNodeId)
      || (activeDockComponent === 'kanban'
        ? selectedTaskId === task.id && normalizedFocusedNodeId === cardNodeId
        : hasActiveTaskSession);
    const doneSubtaskCount = allSubtasks.filter((child) => normalizeTaskStatus(child.status) === 'done').length;
    const hasRunning =
      task.sessions.some((s) => resolveSessionAvatarStatus(task.id, cardNodeId, s.id) === 'busy')
      || isTaskBusyOnNode(task.id, cardNodeId)
      || allSubtasks.some((child) =>
        child.sessions.some((s) => resolveSessionAvatarStatus(child.id, cardNodeId, s.id) === 'busy')
        || isTaskBusyOnNode(child.id, cardNodeId),
      );
    const cardRefKey = `${cardNodeId}:${task.id}`;

    return (
      <div
        key={cardRefKey}
        ref={(node) => {
          if (node) {
            taskCardRefs.current.set(cardRefKey, node);
            taskCardRefs.current.set(task.id, node);
          } else {
            taskCardRefs.current.delete(cardRefKey);
            if (taskCardRefs.current.get(task.id) === null) {
              taskCardRefs.current.delete(task.id);
            }
          }
        }}
        data-testid={`sidebar-task-card-${task.id}`}
        data-node-id={cardNodeId}
        data-selected={isSelected ? 'true' : 'false'}
        onContextMenu={(event) =>
          contextMenu.open(event, {
            task,
            nodeId: cardNodeId,
            isArchived: safeStatus === 'archived',
          })
        }
        className={`relative rounded-[10px] transition-colors ${
          isSelected ? 'bg-[var(--surface-active)]' : ''
        }`}
      >
        <button
          type="button"
          title={`${task.title} (${STATUS_LABEL[safeStatus]}) · 点击查看项目详情`}
          onClick={() => {
            if (cardNodeId !== normalizedActiveNodeId) {
              setActiveNodeId(cardNodeId);
            }
            selectTaskOnNode(task.id, cardNodeId);
            workspaceActions.openKanban();
            setDrawerTarget({ taskId: task.id, nodeId: cardNodeId });
          }}
          className={`flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors ${
            isSelected
              ? 'text-foreground'
              : 'text-foreground/90 hover:bg-[var(--surface-hover)]'
          }`}
        >
          {safeStatus === 'done' && (
            <CheckCircle2
              aria-hidden="true"
              data-testid={`sidebar-task-done-icon-${task.id}`}
              className="h-3.5 w-3.5 shrink-0 text-emerald-500/85"
            />
          )}
          <span
            className={`min-w-0 flex-1 truncate text-[13px] ${
              (safeStatus === 'done' || safeStatus === 'archived') && !isSelected
                ? 'font-medium text-muted-foreground/75'
                : 'font-medium text-foreground'
            }`}
          >
            {task.title}
          </span>
          {options?.showNodeBadge && group.isRemote && (
            <span
              data-testid={`sidebar-archived-node-badge-${task.id}`}
              className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/50"
            >
              {formatPlatformBadge(group.platform, true)}
            </span>
          )}
          {safeStatus === 'archived' && (
            <span
              data-testid={`sidebar-task-archived-badge-${task.id}`}
              className="shrink-0 text-[10px] font-medium text-muted-foreground/55"
            >
              已结项
            </span>
          )}
          {allSubtasks.length > 0 && (
            <span
              title={`子任务 ${doneSubtaskCount}/${allSubtasks.length}`}
              className="shrink-0 text-[11px] tabular-nums text-muted-foreground/55"
            >
              {doneSubtaskCount}/{allSubtasks.length}
            </span>
          )}
          {hasRunning && (
            <span
              data-running-indicator={`task:${task.id}`}
              className="inline-flex shrink-0 items-center justify-center"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5" />
            </span>
          )}
        </button>
      </div>
    );
  };

  return (
    <div
      data-testid="sidebar-task-list"
      data-embedded={embedded ? 'true' : 'false'}
      className={embedded ? 'flex flex-col' : 'flex h-full min-h-0 flex-col'}
    >
      <div
        className={
          embedded
            ? 'px-2 pb-1 pt-0.5'
            : `min-h-0 flex-1 overflow-y-auto px-2 pb-2 ${hideSectionHeader ? 'pt-2' : 'pt-2.5'}`
        }
      >
        {!hideSectionHeader && !embedded && (
          <div
            data-testid="sidebar-tasks-section-header"
            className="mb-1.5 flex items-center justify-between gap-1 px-1"
          >
            <span className="text-[11px] font-medium text-muted-foreground/80">项目</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                title="任务看板"
                aria-label="看板"
                onClick={() => workspaceActions.openKanban()}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelKanbanIcon className="h-3 w-3" />
              </button>
              <button
                type="button"
                title="新建项目"
                aria-label="新建项目"
                onClick={() => setModalState({ mode: 'create' })}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建</span>
              </button>
            </div>
          </div>
        )}

        <div className="space-y-2.5">
          {hasSearchQuery && visibleNodeGroups.length === 0 && allArchivedItems.length === 0 ? (
            <p className="px-2 py-4 text-center text-xs text-muted-foreground">没有匹配的项目</p>
          ) : (
            visibleNodeGroups.map((group) => {
              const isExpanded = hasSearchQuery || nodeExpandedMap[group.nodeId] !== false;
              return (
                <section
                  key={group.nodeId}
                  data-testid={`projects-node-group-${group.nodeId}`}
                  className="space-y-1"
                >
                  <button
                    type="button"
                    data-testid={`projects-node-toggle-${group.nodeId}`}
                    aria-expanded={isExpanded}
                    onClick={() => toggleNodeCollapse(group.nodeId)}
                    className="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                      )}
                      <span
                        data-testid={`projects-node-platform-${group.nodeId}`}
                        className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/55"
                      >
                        {formatPlatformBadge(group.platform, group.isRemote)}
                      </span>
                      <span
                        className={`truncate text-[12px] font-medium ${
                          group.isOffline ? 'text-muted-foreground/65' : 'text-muted-foreground'
                        }`}
                      >
                        {group.label}
                      </span>
                      {group.isOffline && (
                        <span
                          data-testid={`projects-node-offline-badge-${group.nodeId}`}
                          className="shrink-0 text-[10px] font-medium text-muted-foreground/55"
                        >
                          离线
                        </span>
                      )}
                    </div>
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/55">
                      {group.activeTasks.length}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="space-y-0.5 pl-0.5">
                      {group.isLoading && group.activeTasks.length === 0 && group.archivedTasks.length === 0 ? (
                        <p className="px-2.5 py-2 text-[11px] text-muted-foreground/70">加载中…</p>
                      ) : group.activeTasks.length === 0 && group.archivedTasks.length === 0 ? (
                        <p className="px-2.5 py-1.5 text-[11px] text-muted-foreground/65">暂无项目</p>
                      ) : (
                        group.activeTasks.map((task) => renderTaskCard(task, group))
                      )}

                      {group.archivedTasks.length > 0 && (() => {
                        const isNodeArchivedOpen =
                          (hasSearchQuery && group.archivedTasks.length > 0)
                          || Boolean(archivedExpandedByNode[group.nodeId]);
                        return (
                          <div
                            data-testid={`projects-node-archived-section-${group.nodeId}`}
                            className="mt-1.5 border-t border-[var(--surface-hairline)] pt-1.5"
                          >
                            <button
                              type="button"
                              data-testid={`projects-node-archived-toggle-${group.nodeId}`}
                              aria-expanded={isNodeArchivedOpen}
                              onClick={() => handleToggleNodeArchived(group.nodeId)}
                              className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11px] font-medium text-muted-foreground/75 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                            >
                              {isNodeArchivedOpen ? (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                              )}
                              <span className="truncate">已归档 ({group.archivedTasks.length})</span>
                              {isLoadingArchived && <Loader2 className="h-3 w-3 animate-spin" />}
                            </button>

                            {isNodeArchivedOpen && (
                              <div className="mt-0.5 space-y-0.5">
                                {group.archivedTasks.map((task) => renderTaskCard(task, group))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>

      {footerRightAction && (
        <div
          data-testid="sidebar-tasks-footer"
          className={
            embedded
              ? 'relative flex shrink-0 items-center justify-end gap-2 px-1.5 pb-1 pt-0.5'
              : 'relative flex shrink-0 items-center justify-end gap-2 border-t border-[var(--surface-hairline)] px-2 py-1.5'
          }
        >
          {footerRightAction}
        </div>
      )}

      {modalState && (
        <TaskFormModal
          initialTask={modalState.mode === 'edit' ? modalState.task : null}
          defaultParentId={modalState.mode === 'create' ? modalState.defaultParentId ?? null : null}
          parentCandidates={parentCandidates}
          hasSubtasks={Boolean(
            modalState.mode === 'edit'
            && modalState.task
            && (modalNodeGroup?.tree.childrenByParentId.get(modalState.task.id)?.length ?? 0) > 0,
          )}
          availableRepos={modalNodeGroup?.snapshot.availableRepos ?? availableRepos}
          nodeId={modalState.nodeId ?? normalizedActiveNodeId}
          onClose={() => setModalState(null)}
          onSubmit={async (values) => {
            const targetNode = modalState.nodeId ? normalizePeerId(modalState.nodeId, selfPeerId) : undefined;
            if (modalState.mode === 'edit' && modalState.task) {
              await updateTask(
                modalState.task.id,
                {
                  title: values.title,
                  parentId: values.parentId,
                  status: values.status,
                  repos: values.repos,
                },
                targetNode,
              );
            } else {
              await createTask(values, targetNode);
            }
          }}
        />
      )}

      <AppContextMenu
        anchor={contextMenu.state?.anchor ?? null}
        items={contextMenuItems}
        onClose={contextMenu.close}
        ariaLabel="项目右键菜单"
        testId="sidebar-project-context-menu"
      />

      {pendingConfirmAction && (
        <ProjectActionConfirmModal
          action={pendingConfirmAction}
          onClose={() => setPendingConfirmAction(null)}
          onConfirm={handleConfirmContextAction}
        />
      )}

      {(() => {
        if (!drawerTarget || !TaskDetailDrawer) return null;
        const targetGroup = nodeGroupById.get(drawerTarget.nodeId);
        if (!targetGroup) return null;
        const rawDrawerTask = targetGroup.tree.taskById.get(drawerTarget.taskId) ?? null;
        if (!rawDrawerTask) return null;
        const drawerParentTask = rawDrawerTask.parentId
          ? targetGroup.tree.taskById.get(rawDrawerTask.parentId) ?? null
          : null;
        const drawerSubtasks = targetGroup.tree.childrenByParentId.get(rawDrawerTask.id) ?? [];
        const drawerNode = (
          <TaskDetailDrawer
            key={`${drawerTarget.nodeId}:${rawDrawerTask.id}`}
            task={rawDrawerTask}
            parentTask={drawerParentTask}
            subtasks={drawerSubtasks}
            availableAgents={
              agentsCtx?.agents && agentsCtx.agents.length > 0
                ? (agentsCtx.agents as unknown as ComponentProps<typeof TaskDetailDrawer>['availableAgents'])
                : drawerAgents
            }
            availableRepos={targetGroup.snapshot.availableRepos}
            workbenchRoot={targetGroup.snapshot.workbenchRoot}
            activeNodeId={drawerTarget.nodeId}
            activeRepoDrawer={activeRepoDrawer}
            repoGitSummaries={targetGroup.snapshot.repoGitSummaries}
            busySessionIds={busySessionIds}
            workspaceActions={workspaceActions}
            onClose={() => setDrawerTarget(null)}
            onSelectTask={(nextId) => {
              selectTaskOnNode(nextId, drawerTarget.nodeId);
              setDrawerTarget({ taskId: nextId, nodeId: drawerTarget.nodeId });
            }}
            onToggleRepoByName={(repo) => toggleRepoByName?.(repo, drawerTarget.nodeId)}
            onToggleRepoDrawer={(target) => toggleRepoDrawer?.(target)}
            onUpdateTask={(taskId, patch) => updateTask(taskId, patch, drawerTarget.nodeId)}
            onUpdateTaskStatus={(taskId, status) => updateTask(taskId, { status }, drawerTarget.nodeId)}
            onCreateSubtask={(input) => createTask(input, drawerTarget.nodeId)}
            onRefreshTasks={() => refreshTasks?.(drawerTarget.nodeId) ?? Promise.resolve()}
          />
        );
        return typeof document !== 'undefined' && document.body
          ? createPortal(drawerNode, document.body)
          : drawerNode;
      })()}
    </div>
  );
}
