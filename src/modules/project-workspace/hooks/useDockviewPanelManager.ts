import { useCallback, useEffect, useRef } from 'react';
import type { DockviewApi, DockviewReadyEvent } from 'dockview-react';

import { useGroupChatOptional } from '@/modules/group-chat';
import { FRIDAY_RENAME_COMPANION_TERMINAL_EVENT } from '@/modules/project-workspace/CompanionTerminalDockHost';
import { useNodes } from '@/modules/nodes';
import {
  GROUP_CHAT_PANEL_ID,
  POKEDEX_BOARD_PANEL_ID,
  QUOTA_BOARD_PANEL_ID,
  type FileDockParams,
  type TerminalDockParams,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import {
  deriveFallbackProjectRoot,
  filePanelId,
  findBestMatchingLocalProject,
  findMatchingFileInTree,
  notifyActiveDockPanel,
  resolveTaskFilePathForOwner,
  resolveTerminalLinkPath,
  type WorkspaceFileTreeEntry,
} from '@/modules/project-workspace/utils/workspacePathUtils';
import type { TerminalFileLinkTarget } from '@/modules/shell';
import { useTasks } from '@/modules/tasks';
import { api as cloudcliApi } from '@/shared/api';
import type { ActiveDockPanelState } from '@/shared/hooks/useActiveDockPanel';
import type { LightboxImageItem } from '@/shared/ui';

const LIGHTBOX_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

function collectSiblingImageFiles(
  entries: WorkspaceFileTreeEntry[],
  targetPath: string,
): Array<{ name: string; path: string }> {
  const normTarget = targetPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normTarget.lastIndexOf('/');
  const targetDir = slash >= 0 ? normTarget.slice(0, slash) : '';
  const results: Array<{ name: string; path: string }> = [];

  const walk = (list: WorkspaceFileTreeEntry[]) => {
    for (const item of list) {
      if (item.type === 'directory' && Array.isArray(item.children)) {
        walk(item.children);
        continue;
      }
      if (item.type !== 'file' || !item.path) continue;
      const norm = item.path.replace(/\\/g, '/').replace(/\/+$/, '');
      const idx = norm.lastIndexOf('/');
      const dir = idx >= 0 ? norm.slice(0, idx) : '';
      const name = item.name || norm.slice(idx + 1);
      if (dir === targetDir && LIGHTBOX_IMAGE_EXT_RE.test(name)) {
        results.push({ name, path: item.path });
      }
    }
  };

  walk(entries);
  return results;
}
import {
  isLocalNode,
  isRemoteNode,
  KANBAN_PANEL_ID,
  normalizePathKey,
  normalizePeerId,
  toSupportedProvider,
} from '@/shared/nodeRouting';
import type {
  CodeEditorDiffInfo,
  LLMProvider,
  Project,
  ProjectSession,
} from '@/shared/types';
import { resolveSessionProvider } from '@/shared/utils';

export type SingletonDockPanelKey = 'kanban' | 'quota-board' | 'pokedex-board' | 'groupChat';

type SingletonDockPanelSpec = {
  id: string;
  component: SingletonDockPanelKey;
  tabComponent?: string;
  title: string;
  positionIndex?: number;
};

export const SINGLETON_DOCK_PANELS: Record<SingletonDockPanelKey, SingletonDockPanelSpec> = {
  kanban: { id: KANBAN_PANEL_ID, component: 'kanban', title: '工作台' },
  'quota-board': {
    id: QUOTA_BOARD_PANEL_ID,
    component: 'quota-board',
    tabComponent: 'quota-board',
    title: '额度',
  },
  'pokedex-board': {
    id: POKEDEX_BOARD_PANEL_ID,
    component: 'pokedex-board',
    tabComponent: 'pokedex-board',
    title: '精灵图鉴',
  },
  groupChat: {
    id: GROUP_CHAT_PANEL_ID,
    component: 'groupChat',
    title: '聊天',
    positionIndex: 0,
  },
};

export type BoundTerminalSessionMeta = {
  sessionId: string;
  provider: string;
  nodeId: string;
};

export type PanelTaskMeta = {
  taskId?: string;
  nodeId: string;
  agentId?: string;
  cwd?: string;
};

export type UseDockviewPanelManagerOptions = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  newSessionTrigger: number;
  sessionSelectTrigger: number;
  onDockSessionFocus?: (project: Project, session: ProjectSession) => void;
};

/**
 * Manages Dockview API lifecycle, singleton board panels, file panels,
 * task/node project resolution, and session-binding / panel-kill registries.
 */
export type DisambiguatedFileTabInput = {
  id: string;
  filePath: string;
  nodeId: string;
  formatTitle: (baseLabel: string) => string;
};

/**
 * Computes tab titles for all open file panels, automatically appending the shortest unique
 * parent folder suffix (e.g. `README.md · friday` vs `README.md · task-management`) whenever
 * two or more open tabs on the same node share an identical filename.
 */
export function computeDisambiguatedFileTabTitles(
  entries: readonly DisambiguatedFileTabInput[],
): Map<string, string> {
  const result = new Map<string, string>();
  const buckets = new Map<string, DisambiguatedFileTabInput[]>();

  for (const entry of entries) {
    const normalized = entry.filePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const fileName = normalized.split('/').pop() || entry.filePath;
    const key = `${entry.nodeId}::${fileName.toLowerCase()}`;
    const list = buckets.get(key);
    if (list) list.push(entry);
    else buckets.set(key, [entry]);
  }

  for (const group of buckets.values()) {
    if (group.length === 1) {
      const only = group[0];
      const normalized = only.filePath.replace(/\\/g, '/').replace(/\/+$/, '');
      const fileName = normalized.split('/').pop() || only.filePath;
      result.set(only.id, only.formatTitle(fileName));
      continue;
    }

    const parsed = group.map((entry) => {
      const normalized = entry.filePath.replace(/\\/g, '/').replace(/\/+$/, '');
      const segments = normalized.split('/').filter(Boolean);
      const fileName = segments.pop() || entry.filePath;
      return { entry, fileName, dirSegments: segments };
    });

    for (const item of parsed) {
      let depth = 1;
      let suffix = '';
      const maxDepth = Math.max(1, item.dirSegments.length);
      while (depth <= maxDepth) {
        const candidate = item.dirSegments.slice(-depth).join('/');
        const hasCollision = parsed.some(
          (other) =>
            other.entry.id !== item.entry.id
            && other.dirSegments.slice(-depth).join('/').toLowerCase() === candidate.toLowerCase(),
        );
        suffix = candidate;
        if (!hasCollision) break;
        depth += 1;
      }
      const label = suffix ? `${item.fileName} · ${suffix}` : item.fileName;
      result.set(item.entry.id, item.entry.formatTitle(label));
    }
  }

  return result;
}

const MAX_GALLERY_ITEMS = 40;

function revokeBlobUrlSafe(url: string): void {
  if (!url.startsWith('blob:')) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke failures in non-browser or already-revoked environments.
  }
}

/**
 * Selects up to `maxItems` sibling images centered around `targetKey` so opening the 41st+
 * image in a large directory ALWAYS retains the clicked image and its immediate neighbors.
 */
function selectGalleryWindow<T extends { path: string }>(
  siblings: T[],
  targetKey: string,
  maxItems: number = MAX_GALLERY_ITEMS,
): T[] {
  if (siblings.length <= maxItems) return siblings;
  const targetIdx = siblings.findIndex((item) => normalizePathKey(item.path) === targetKey);
  if (targetIdx < 0) return siblings.slice(0, maxItems);
  const half = Math.floor(maxItems / 2);
  let start = Math.max(0, targetIdx - half);
  let end = start + maxItems;
  if (end > siblings.length) {
    end = siblings.length;
    start = Math.max(0, end - maxItems);
  }
  return siblings.slice(start, end);
}

export function useDockviewPanelManager({
  projects,
  selectedProject,
  selectedSession,
  newSessionTrigger,
  sessionSelectTrigger,
  onDockSessionFocus,
}: UseDockviewPanelManagerOptions) {
  const { activeNodeId, selfPeerId, getNodeLabel } = useNodes();
  const {
    tasks,
    availableRepos,
    workbenchRoot,
    workbenchProjectId,
    setSelectedTaskId,
    setFocusedTask,
    getNodeSnapshot,
    refreshTasks,
    openRepoDrawer,
    registerWorkspaceActions,
  } = useTasks();

  const dockApiRef = useRef<DockviewApi | null>(null);
  const tasksRef = useRef(tasks);
  const activeNodeIdRef = useRef(activeNodeId);
  const selfPeerIdRef = useRef(selfPeerId);
  const projectsRef = useRef(projects);
  const availableReposRef = useRef(availableRepos);
  const workbenchRootRef = useRef(workbenchRoot);
  const workbenchProjectIdRef = useRef(workbenchProjectId);
  const selectedProjectRef = useRef(selectedProject);
  const selectedSessionRef = useRef(selectedSession);
  const sessionSelectTriggerRef = useRef(sessionSelectTrigger);
  const onDockSessionFocusRef = useRef(onDockSessionFocus);
  const lastNewSessionTriggerRef = useRef(newSessionTrigger);
  const lastOpenedSessionKeyRef = useRef<string | null>(null);
  const newSessionTriggerRef = useRef(newSessionTrigger);

  // Maps newly created terminal panel IDs to the native session ID once the CLI reports it.
  const boundSessionsRef = useRef(new Map<string, BoundTerminalSessionMeta>());
  // Maps task/agent-launched terminal panel IDs to their owning task/agent metadata for automatic session binding.
  const panelTaskMetaRef = useRef(new Map<string, PanelTaskMeta>());
  // Maps open terminal panel IDs to their WebSocket kill callbacks so closing a tab terminates its PTY.
  const panelKillHandlersRef = useRef(new Map<string, () => void>());
  // Caches lazily fetched remote workbench projects so cross-node file opens work even before visiting that node.
  const remoteWorkbenchProjectsRef = useRef(new Map<string, Project>());
  const remoteWorkbenchFetchRef = useRef(new Map<string, Promise<Project | null>>());
  const dockDisposablesRef = useRef<Array<{ dispose?: () => void }>>([]);
  // Monotonic token guarding async image-lightbox sibling hydration against races & close.
  const activeGalleryRequestIdRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleClose = () => {
      activeGalleryRequestIdRef.current += 1;
    };
    const handleExternalOpen = (event: Event) => {
      const incomingId = (event as CustomEvent<{ requestId?: number } | undefined>).detail?.requestId;
      if (typeof incomingId !== 'number' || incomingId !== activeGalleryRequestIdRef.current) {
        activeGalleryRequestIdRef.current += 1;
      }
    };
    window.addEventListener('friday:close-image-lightbox', handleClose);
    window.addEventListener('friday:open-image-lightbox', handleExternalOpen);
    return () => {
      activeGalleryRequestIdRef.current += 1;
      window.removeEventListener('friday:close-image-lightbox', handleClose);
      window.removeEventListener('friday:open-image-lightbox', handleExternalOpen);
    };
  }, []);

  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  useEffect(() => {
    availableReposRef.current = availableRepos;
  }, [availableRepos]);

  useEffect(() => {
    workbenchRootRef.current = workbenchRoot;
    workbenchProjectIdRef.current = workbenchProjectId;
  }, [workbenchProjectId, workbenchRoot]);

  useEffect(() => {
    selectedProjectRef.current = selectedProject;
  }, [selectedProject]);

  useEffect(() => {
    selectedSessionRef.current = selectedSession;
  }, [selectedSession]);

  useEffect(() => {
    sessionSelectTriggerRef.current = sessionSelectTrigger;
  }, [sessionSelectTrigger]);

  useEffect(() => {
    onDockSessionFocusRef.current = onDockSessionFocus;
  }, [onDockSessionFocus]);

  useEffect(() => {
    newSessionTriggerRef.current = newSessionTrigger;
  }, [newSessionTrigger]);

  const formatNodeTabTitle = useCallback(
    (baseTitle: string, nodeId?: string): string => {
      const normalized = normalizePeerId(nodeId, selfPeerIdRef.current);
      if (isLocalNode(normalized, selfPeerIdRef.current)) return baseTitle;
      return `[${getNodeLabel(normalized)}] ${baseTitle}`;
    },
    [getNodeLabel],
  );

  const readNodeContext = useCallback(
    (nodeId?: string) => {
      const normalized = normalizePeerId(nodeId, selfPeerIdRef.current);
      const snapshot = getNodeSnapshot?.(normalized);
      if (snapshot && (snapshot.workbenchRoot || snapshot.workbenchProjectId || snapshot.tasks.length > 0)) {
        return {
          nodeId: normalized,
          tasks: snapshot.tasks,
          availableRepos: snapshot.availableRepos,
          workbenchRoot: snapshot.workbenchRoot,
          workbenchProjectId: snapshot.workbenchProjectId,
        };
      }
      if (!getNodeSnapshot || normalized === normalizePeerId(activeNodeIdRef.current, selfPeerIdRef.current)) {
        return {
          nodeId: normalized,
          tasks: tasksRef.current,
          availableRepos: availableReposRef.current,
          workbenchRoot: workbenchRootRef.current,
          workbenchProjectId: workbenchProjectIdRef.current,
        };
      }
      return {
        nodeId: normalized,
        tasks: [],
        availableRepos: [],
        workbenchRoot: '',
        workbenchProjectId: null,
      };
    },
    [getNodeSnapshot],
  );

  const canReadLocalProjectsCache = useCallback(
    (nodeId?: string): boolean => {
      const selfId = selfPeerIdRef.current;
      return (
        isLocalNode(normalizePeerId(nodeId, selfId), selfId)
        && isLocalNode(normalizePeerId(activeNodeIdRef.current, selfId), selfId)
      );
    },
    [],
  );

  const resolveWorkbenchProject = useCallback(
    (nodeId?: string): Project | null => {
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(nodeId, selfId);
      const nodeCtx = readNodeContext(normalizedNode);
      const root = nodeCtx.workbenchRoot;
      const wbProjectId = nodeCtx.workbenchProjectId;

      if (isRemoteNode(normalizedNode, selfId)) {
        if (root || wbProjectId) {
          const effectiveRoot = root || 'workbench';
          return {
            projectId: wbProjectId ?? `workbench:${normalizedNode}`,
            path: effectiveRoot,
            fullPath: effectiveRoot,
            displayName: effectiveRoot.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'workbench',
          };
        }
        return remoteWorkbenchProjectsRef.current.get(normalizedNode) ?? null;
      }

      const canReadLocalCache = canReadLocalProjectsCache(normalizedNode);
      const allProjects = canReadLocalCache ? projectsRef.current : [];
      if (wbProjectId) {
        const matchedById = allProjects.find((item) => item.projectId === wbProjectId);
        if (matchedById) return matchedById;
      }
      if (root) {
        const targetKey = normalizePathKey(root);
        const matchedByPath = allProjects.find(
          (item) => normalizePathKey(item.fullPath || item.path || '') === targetKey,
        );
        if (matchedByPath) return matchedByPath;
        return {
          projectId: wbProjectId ?? 'workbench',
          path: root,
          fullPath: root,
          displayName: 'workbench',
        };
      }
      return canReadLocalCache ? selectedProjectRef.current : null;
    },
    [canReadLocalProjectsCache, readNodeContext],
  );

  const resolveProjectForRepo = useCallback(
    (repoName?: string, nodeId?: string): Project | null => {
      const normalizedNode = normalizePeerId(nodeId, selfPeerIdRef.current);
      const canReadLocalCache = canReadLocalProjectsCache(normalizedNode);
      const nodeCtx = readNodeContext(normalizedNode);
      const trimmed = repoName?.trim();
      if (!trimmed) {
        return resolveWorkbenchProject(normalizedNode) ?? (canReadLocalCache ? selectedProjectRef.current : null);
      }

      const repoInfo = nodeCtx.availableRepos.find(
        (repo) => repo.name.toLowerCase() === trimmed.toLowerCase(),
      );
      const root = nodeCtx.workbenchRoot;
      const isAbsoluteTrimmed = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
      const expectedPath = repoInfo?.path ?? (isAbsoluteTrimmed ? trimmed : (root ? `${root.replace(/[\\/]+$/, '')}/${trimmed}` : ''));
      const expectedKey = expectedPath ? normalizePathKey(expectedPath) : '';

      if (canReadLocalCache) {
        const allProjects = projectsRef.current;
        const matched = expectedKey
          ? allProjects.find(
              (item) => normalizePathKey(item.fullPath || item.path || '') === expectedKey,
            )
          : allProjects.find(
              (item) => item.displayName.toLowerCase() === trimmed.toLowerCase(),
            );
        if (matched) return matched;
      }

      if (expectedPath) {
        return {
          projectId: repoInfo?.projectId ?? nodeCtx.workbenchProjectId ?? `repo:${trimmed}`,
          path: expectedPath,
          fullPath: expectedPath,
          displayName: trimmed,
        };
      }

      return resolveWorkbenchProject(normalizedNode) ?? (canReadLocalCache ? selectedProjectRef.current : null);
    },
    [canReadLocalProjectsCache, readNodeContext, resolveWorkbenchProject],
  );

  const resolveFridayProject = useCallback(
    (nodeId?: string): Project | null => {
      const normalizedNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, selfPeerIdRef.current);
      const workbenchProject = resolveWorkbenchProject(normalizedNode);
      if (!workbenchProject) return null;
      const nodeCtx = readNodeContext(normalizedNode);
      const baseRoot = (nodeCtx.workbenchRoot || workbenchProject.fullPath || workbenchProject.path || '').replace(/[\\/]+$/, '');
      if (!baseRoot) return workbenchProject;
      const fridayPath = `${baseRoot}/tasks/_friday`;
      const matched = canReadLocalProjectsCache(normalizedNode)
        ? projectsRef.current.find(
            (item) => normalizePathKey(item.fullPath || item.path || '') === normalizePathKey(fridayPath),
          )
        : undefined;
      if (matched) return matched;
      return {
        ...workbenchProject,
        path: fridayPath,
        fullPath: fridayPath,
        displayName: '星期五',
      };
    },
    [canReadLocalProjectsCache, readNodeContext, resolveWorkbenchProject],
  );

  const resolveTaskDirProject = useCallback(
    (taskId: string, nodeId: string): Project | null => {
      const normalizedNode = normalizePeerId(nodeId, selfPeerIdRef.current);
      const nodeCtx = readNodeContext(normalizedNode);
      const task = nodeCtx.tasks.find((item) => item.id === taskId);
      const taskDir = task?.taskDir?.trim();
      if (!taskDir) return null;
      const workbenchProject = resolveWorkbenchProject(normalizedNode);
      if (!workbenchProject) return null;
      if (canReadLocalProjectsCache(normalizedNode)) {
        const matched = projectsRef.current.find(
          (item) => normalizePathKey(item.fullPath || item.path || '') === normalizePathKey(taskDir),
        );
        if (matched) return matched;
      }
      return {
        ...workbenchProject,
        path: taskDir,
        fullPath: taskDir,
        displayName: task?.title?.trim() || taskId,
      };
    },
    [canReadLocalProjectsCache, readNodeContext, resolveWorkbenchProject],
  );

  const resolveProjectForAbsolutePath = useCallback(
    (absolutePath: string, fallbackProject?: Project, nodeId?: string): Project | null => {
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(nodeId, selfId);
      if (isRemoteNode(normalizedNode, selfId)) {
        if (fallbackProject?.projectId) return fallbackProject;
        return resolveWorkbenchProject(normalizedNode);
      }

      const canReadLocalCache = canReadLocalProjectsCache(selfId);
      const bestMatch = canReadLocalCache
        ? findBestMatchingLocalProject(absolutePath, projectsRef.current)
        : null;
      if (bestMatch) return bestMatch;
      if (fallbackProject?.projectId) return fallbackProject;
      return resolveWorkbenchProject(selfId) ?? (canReadLocalCache ? selectedProjectRef.current : null);
    },
    [canReadLocalProjectsCache, resolveWorkbenchProject],
  );

  const ensureRemoteWorkbenchProject = useCallback(
    async (nodeId: string): Promise<Project | null> => {
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(nodeId, selfId);
      const cached = resolveWorkbenchProject(normalizedNode);
      if (cached) return cached;
      if (!isRemoteNode(normalizedNode, selfId)) return null;

      const inflight = remoteWorkbenchFetchRef.current.get(normalizedNode);
      if (inflight) return inflight;

      const fetchPromise = (async () => {
        try {
          const response = await cloudcliApi.tasks.listForNode(normalizedNode);
          if (!response.ok) return null;
          const payload = (await response.json()) as {
            workbenchRoot?: string;
            workbenchProjectId?: string | null;
          };
          const root = typeof payload?.workbenchRoot === 'string' ? payload.workbenchRoot.trim() : '';
          const wbProjectId = typeof payload?.workbenchProjectId === 'string' && payload.workbenchProjectId.trim()
            ? payload.workbenchProjectId.trim()
            : null;
          if (!root && !wbProjectId) return null;

          const effectiveRoot = root || 'workbench';
          const resolvedOwner: Project = {
            projectId: wbProjectId ?? `workbench:${normalizedNode}`,
            path: effectiveRoot,
            fullPath: effectiveRoot,
            displayName: effectiveRoot.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'workbench',
          };
          remoteWorkbenchProjectsRef.current.set(normalizedNode, resolvedOwner);
          void refreshTasks?.(normalizedNode);
          return resolvedOwner;
        } catch {
          return null;
        } finally {
          remoteWorkbenchFetchRef.current.delete(normalizedNode);
        }
      })();

      remoteWorkbenchFetchRef.current.set(normalizedNode, fetchPromise);
      return fetchPromise;
    },
    [refreshTasks, resolveWorkbenchProject],
  );

  const resolveTaskForPanel = useCallback(
    (panel: { id: string; api?: { component?: string }; params?: unknown } | null | undefined): { taskId: string; nodeId: string } | null => {
      if (!panel) return null;
      const component = panel.api?.component;
      if (component === 'terminal') {
        const params = panel.params as Partial<TerminalDockParams> | undefined;
        const explicitMeta = panelTaskMetaRef.current.get(panel.id);
        const panelNodeId = normalizePeerId(explicitMeta?.nodeId ?? params?.nodeId, selfPeerIdRef.current);
        const explicitTaskId = explicitMeta?.taskId ?? params?.taskId;
        if (explicitTaskId) {
          return { taskId: explicitTaskId, nodeId: panelNodeId };
        }
        const bound = boundSessionsRef.current.get(panel.id);
        const activeSessionId = params?.session?.id ?? bound?.sessionId;
        if (!activeSessionId) return null;
        const nodeTasks = readNodeContext(panelNodeId).tasks;
        const matchedTask = nodeTasks.find((task) => task.sessions.some((s) => s.id === activeSessionId));
        return matchedTask ? { taskId: matchedTask.id, nodeId: panelNodeId } : null;
      }
      if (component === 'file') {
        const params = panel.params as Partial<FileDockParams> | undefined;
        const filePath = params?.file?.path;
        if (!filePath) return null;
        const panelNodeId = normalizePeerId(params?.nodeId ?? params?.file?.nodeId, selfPeerIdRef.current);
        const fileKey = normalizePathKey(filePath);
        const nodeTasks = readNodeContext(panelNodeId).tasks;
        const matchedTask = nodeTasks.find((task) => {
          const readmeKey = normalizePathKey(task.readmePath);
          const taskDirKey = normalizePathKey(task.taskDir);
          return fileKey === readmeKey || fileKey === taskDirKey || fileKey.startsWith(`${taskDirKey}/`);
        });
        return matchedTask ? { taskId: matchedTask.id, nodeId: panelNodeId } : null;
      }
      return null;
    },
    [readNodeContext],
  );

  const syncSelectedTaskForPanel = useCallback(
    (panel: { id: string; api?: { component?: string }; params?: unknown } | null | undefined) => {
      const matched = resolveTaskForPanel(panel);
      if (!matched) return;
      if (setFocusedTask) {
        setFocusedTask(matched.taskId, matched.nodeId);
      } else {
        setSelectedTaskId(matched.taskId);
      }
    },
    [resolveTaskForPanel, setFocusedTask, setSelectedTaskId],
  );

  const describeDockPanel = useCallback(
    (panel: { id: string; api?: { component?: string }; params?: unknown } | null | undefined): ActiveDockPanelState => {
      if (!panel || !panel.api?.component) {
        return { component: 'home', panelId: null, sessionId: null, nodeId: null };
      }
      const component = panel.api.component;
      if (component === 'terminal') {
        const params = panel.params as Partial<TerminalDockParams> | undefined;
        const bound = boundSessionsRef.current.get(panel.id);
        const explicitMeta = panelTaskMetaRef.current.get(panel.id);
        const sessionId = params?.session?.id ?? bound?.sessionId ?? null;
        const nodeId = normalizePeerId(bound?.nodeId ?? explicitMeta?.nodeId ?? params?.nodeId, selfPeerIdRef.current);
        return {
          component: 'terminal',
          panelId: panel.id,
          sessionId,
          nodeId,
        };
      }
      if (component === 'file') {
        const params = panel.params as Partial<FileDockParams> | undefined;
        const nodeId = normalizePeerId(params?.nodeId ?? params?.file?.nodeId, selfPeerIdRef.current);
        return {
          component: 'file',
          panelId: panel.id,
          sessionId: null,
          nodeId,
        };
      }
      return {
        component,
        panelId: panel.id,
        sessionId: null,
        nodeId: null,
      };
    },
    [],
  );

  const handlePanelFocus = useCallback(
    (panelId: string) => {
      const panel = dockApiRef.current?.getPanel(panelId);
      if (panel) {
        notifyActiveDockPanel(describeDockPanel(panel));
        syncSelectedTaskForPanel(panel);
      }
    },
    [describeDockPanel, syncSelectedTaskForPanel],
  );

  const handleRegisterPanelKill = useCallback((panelId: string, kill: () => void) => {
    panelKillHandlersRef.current.set(panelId, kill);
    return () => {
      if (panelKillHandlersRef.current.get(panelId) === kill) {
        panelKillHandlersRef.current.delete(panelId);
      }
    };
  }, []);

  const handleSessionBound = useCallback(
    (panelId: string, sessionId: string, provider: string) => {
      const previous = boundSessionsRef.current.get(panelId);
      const taskMeta = panelTaskMetaRef.current.get(panelId);
      const selfId = selfPeerIdRef.current;
      const targetNodeId = normalizePeerId(taskMeta?.nodeId ?? previous?.nodeId, selfId);
      boundSessionsRef.current.set(panelId, { sessionId, provider, nodeId: targetNodeId });

      if (dockApiRef.current?.activePanel?.id === panelId) {
        notifyActiveDockPanel({
          component: 'terminal',
          panelId,
          sessionId,
          nodeId: targetNodeId,
        });
      }

      if (!previous || previous.sessionId !== sessionId) {
        if (taskMeta?.agentId) {
          const boundAgentId = taskMeta.agentId;
          const boundCwd = taskMeta.cwd;
          void cloudcliApi.agents
            .update(
              boundAgentId,
              {
                sessionId,
                provider: toSupportedProvider(provider, 'claude'),
                ...(boundCwd ? { launchCwd: boundCwd } : {}),
              },
              isRemoteNode(targetNodeId, selfId) ? targetNodeId : undefined,
            )
            .then(() => {
              if (typeof window !== 'undefined') {
                window.dispatchEvent(
                  new CustomEvent('friday:agents-changed', { detail: { agentId: boundAgentId } }),
                );
              }
            })
            .catch((err: unknown) => {
              console.error('[WorkspaceMain] Failed to bind terminal session to agent:', err);
            });
        }
      }
    },
    [],
  );

  const groupChat = useGroupChatOptional();
  const registerOpenGroupChatPanel = groupChat?.registerOpenGroupChatPanel;
  const pendingSingletonPanelRef = useRef<SingletonDockPanelKey | null>(null);

  const openSingletonPanel = useCallback((key: SingletonDockPanelKey) => {
    const spec = SINGLETON_DOCK_PANELS[key];
    const api = dockApiRef.current;
    if (!api) {
      pendingSingletonPanelRef.current = key;
      return;
    }

    const existing = api.getPanel(spec.id);
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: spec.component, panelId: spec.id, sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: spec.id,
      component: spec.component,
      ...(spec.tabComponent ? { tabComponent: spec.tabComponent } : {}),
      title: spec.title,
      position: referenceGroup
        ? {
            referenceGroup: referenceGroup.id,
            ...(spec.positionIndex !== undefined ? { index: spec.positionIndex } : {}),
          }
        : undefined,
    });
    notifyActiveDockPanel({ component: spec.component, panelId: spec.id, sessionId: null, nodeId: null });
  }, []);

  const openKanban = useCallback(() => openSingletonPanel('kanban'), [openSingletonPanel]);
  const openQuotaBoard = useCallback(() => openSingletonPanel('quota-board'), [openSingletonPanel]);
  const openPokedexBoard = useCallback(() => openSingletonPanel('pokedex-board'), [openSingletonPanel]);
  const openGroupChat = useCallback(() => openSingletonPanel('groupChat'), [openSingletonPanel]);

  useEffect(() => {
    if (!registerOpenGroupChatPanel) return undefined;
    return registerOpenGroupChatPanel(openGroupChat);
  }, [openGroupChat, registerOpenGroupChatPanel]);

  const reconcileDuplicateFileTabTitles = useCallback(() => {
    const api = dockApiRef.current;
    if (!api || !Array.isArray(api.panels)) return;
    const filePanels = api.panels.filter((panel) => panel.api?.component === 'file');
    if (filePanels.length === 0) return;

    const inputs: DisambiguatedFileTabInput[] = [];
    for (const panel of filePanels) {
      const panelParams = panel.params as Partial<FileDockParams> | undefined;
      const filePath = panelParams?.file?.path;
      if (!filePath) continue;
      const panelNodeId = normalizePeerId(panelParams?.file?.nodeId ?? panelParams?.nodeId, selfPeerIdRef.current);
      inputs.push({
        id: panel.id,
        filePath,
        nodeId: panelNodeId,
        formatTitle: (label) => formatNodeTabTitle(label, panelNodeId),
      });
    }

    const titles = computeDisambiguatedFileTabTitles(inputs);
    for (const panel of filePanels) {
      const nextBaseTitle = titles.get(panel.id);
      if (!nextBaseTitle) continue;
      const panelParams = panel.params as Partial<FileDockParams> | undefined;
      const isDirty = typeof panel.title === 'string' && panel.title.endsWith(' ●');
      const nextDisplayTitle = isDirty ? `${nextBaseTitle} ●` : nextBaseTitle;
      if (panelParams?.baseTitle !== nextBaseTitle) {
        panel.api?.updateParameters?.({ baseTitle: nextBaseTitle });
      }
      if (panel.title !== nextDisplayTitle) {
        panel.api?.setTitle?.(nextDisplayTitle);
      }
    }
  }, [formatNodeTabTitle]);

  const openFilePanel = useCallback(
    (
      filePath: string,
      diffInfo: CodeEditorDiffInfo | null = null,
      line: number | null = null,
      fileProject?: Project,
      nodeId?: string,
    ) => {
      const api = dockApiRef.current;
      const normalizedNode = normalizePeerId(nodeId, selfPeerIdRef.current);
      const owner = fileProject
        ?? resolveWorkbenchProject(normalizedNode)
        ?? (canReadLocalProjectsCache(normalizedNode) ? selectedProjectRef.current : null);
      if (!api || !owner) return false;

      const normalizedPath = filePath.replace(/\\/g, '/');
      const fileName = normalizedPath.split('/').pop() || filePath;
      const tabTitle = formatNodeTabTitle(fileName, normalizedNode);
      const projectId = owner.projectId;
      const projectPath = owner.fullPath || owner.path;

      // Unified fullscreen image lightbox for repository / file-tree images (with sibling directory gallery).
      if (!diffInfo && LIGHTBOX_IMAGE_EXT_RE.test(fileName) && typeof window !== 'undefined') {
        const remoteNode = isRemoteNode(normalizedNode, selfPeerIdRef.current) ? normalizedNode : undefined;
        const requestId = activeGalleryRequestIdRef.current + 1;
        activeGalleryRequestIdRef.current = requestId;
        const isStale = () => activeGalleryRequestIdRef.current !== requestId;

        void (async () => {
          const lateUrlsToRevoke: string[] = [];
          const cleanupLateUrls = () => {
            while (lateUrlsToRevoke.length > 0) {
              const url = lateUrlsToRevoke.pop();
              if (url) revokeBlobUrlSafe(url);
            }
          };

          try {
            const primaryResp = await cloudcliApi.readFileBlob(projectId, filePath, {}, remoteNode);
            if (!primaryResp.ok || isStale()) return;
            const primaryBlob = await primaryResp.blob();
            if (isStale()) return;

            const primaryUrl = URL.createObjectURL(primaryBlob);
            const revokeUrls = [primaryUrl];
            const initialItems: LightboxImageItem[] = [{ src: primaryUrl, filename: fileName }];

            window.dispatchEvent(
              new CustomEvent('friday:open-image-lightbox', {
                detail: { items: initialItems, initialIndex: 0, revokeUrls, requestId },
              }),
            );

            // Hydrate sibling images in the same directory asynchronously for prev/next browsing.
            try {
              const treeResp = await cloudcliApi.getFiles(projectId, {}, remoteNode);
              if (isStale()) return;
              const treeJson = treeResp.ok ? ((await treeResp.json()) as unknown) : null;
              if (isStale()) return;

              const treeEntries = Array.isArray(treeJson)
                ? (treeJson as WorkspaceFileTreeEntry[])
                : [];
              const siblings = collectSiblingImageFiles(treeEntries, filePath);
              if (siblings.length > 1) {
                const targetKey = normalizePathKey(filePath);
                const windowedSiblings = selectGalleryWindow(siblings, targetKey, MAX_GALLERY_ITEMS);
                const resolvedItems: LightboxImageItem[] = [];
                let initialIdx = -1;

                for (const sib of windowedSiblings) {
                  if (isStale()) {
                    cleanupLateUrls();
                    return;
                  }
                  if (normalizePathKey(sib.path) === targetKey) {
                    initialIdx = resolvedItems.length;
                    resolvedItems.push({ src: primaryUrl, filename: sib.name });
                    continue;
                  }
                  try {
                    const sibResp = await cloudcliApi.readFileBlob(projectId, sib.path, {}, remoteNode);
                    if (isStale()) {
                      cleanupLateUrls();
                      return;
                    }
                    if (!sibResp.ok) continue;
                    const blob = await sibResp.blob();
                    if (isStale()) {
                      cleanupLateUrls();
                      return;
                    }
                    const url = URL.createObjectURL(blob);
                    lateUrlsToRevoke.push(url);
                    revokeUrls.push(url);
                    resolvedItems.push({ src: url, filename: sib.name });
                  } catch {
                    // Skip unreadable sibling image cleanly.
                  }
                }

                if (isStale()) {
                  cleanupLateUrls();
                  return;
                }

                // Always guarantee the clicked primary image remains selected even if absent from tree.
                if (initialIdx < 0) {
                  initialIdx = 0;
                  resolvedItems.unshift({ src: primaryUrl, filename: fileName });
                }

                if (resolvedItems.length > 1) {
                  lateUrlsToRevoke.length = 0;
                  window.dispatchEvent(
                    new CustomEvent('friday:open-image-lightbox', {
                      detail: { items: resolvedItems, initialIndex: initialIdx, revokeUrls, requestId },
                    }),
                  );
                } else {
                  cleanupLateUrls();
                }
              }
            } catch {
              cleanupLateUrls();
              // Single-image lightbox already displayed cleanly.
            }
          } catch {
            cleanupLateUrls();
            // Ignore transient image fetch error.
          }
        })();
        return true;
      }

      const id = filePanelId(projectId, filePath, normalizedNode);

      const fileData = {
        name: fileName,
        path: filePath,
        projectId,
        projectPath,
        nodeId: normalizedNode,
        diffInfo,
        line,
      };

      const targetPathKey = normalizePathKey(filePath);
      const existing =
        api.getPanel(id)
        ?? api.panels.find((panel) => {
          if (panel.api.component !== 'file') return false;
          const panelParams = panel.params as Partial<FileDockParams> | undefined;
          const panelFile = panelParams?.file;
          if (!panelFile?.path) return false;
          return (
            normalizePeerId(panelFile.nodeId ?? panelParams?.nodeId, selfPeerIdRef.current) === normalizedNode
            && panelFile.projectId === projectId
            && normalizePathKey(panelFile.path) === targetPathKey
          );
        });
      if (existing) {
        existing.api.updateParameters({
          kind: 'file',
          file: fileData,
          projectPath,
          nodeId: normalizedNode,
          baseTitle: tabTitle,
          onPanelFocus: handlePanelFocus,
        } satisfies FileDockParams);
        existing.api.setActive();
        notifyActiveDockPanel({ component: 'file', panelId: existing.id, sessionId: null, nodeId: normalizedNode });
        syncSelectedTaskForPanel(existing);
        return true;
      }

      const referenceGroup = api.activeGroup ?? api.groups[0];
      // Always open files and images as a new tab inside the currently focused pane without auto-splitting.
      const position = referenceGroup ? { referenceGroup: referenceGroup.id } : undefined;

      api.addPanel({
        id,
        component: 'file',
        title: tabTitle,
        params: {
          kind: 'file',
          file: fileData,
          projectPath,
          nodeId: normalizedNode,
          baseTitle: tabTitle,
          onPanelFocus: handlePanelFocus,
        } satisfies FileDockParams,
        position,
      });
      reconcileDuplicateFileTabTitles();
      notifyActiveDockPanel({ component: 'file', panelId: id, sessionId: null, nodeId: normalizedNode });
      syncSelectedTaskForPanel({
        id,
        api: { component: 'file' },
        params: { kind: 'file', file: fileData, projectPath, nodeId: normalizedNode },
      });
      return true;
    },
    [
      canReadLocalProjectsCache,
      formatNodeTabTitle,
      handlePanelFocus,
      reconcileDuplicateFileTabTitles,
      resolveWorkbenchProject,
      syncSelectedTaskForPanel,
    ],
  );

  const handleOpenTerminalFile = useCallback(
    (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => {
      const normalizedNode = normalizePeerId(sourceNodeId, selfPeerIdRef.current);
      const nodeCtx = readNodeContext(normalizedNode);
      const resolved = resolveTerminalLinkPath(target.path, {
        workbenchRoot: nodeCtx.workbenchRoot || '',
        sourceRoot: sourceProject.fullPath || sourceProject.path || '',
        availableRepos: nodeCtx.availableRepos,
      });
      if (!resolved) return;

      const { cleanPath, basename, explicitDirectory, isBareFilename, looksExtensionless } = resolved;
      const ownerProject = resolveProjectForAbsolutePath(cleanPath, sourceProject, normalizedNode);

      // Bare filename with line reference (e.g. `useShellTerminal.ts:269`): resolve against project file tree when not at root.
      if (isBareFilename && ownerProject?.projectId && !explicitDirectory) {
        void (async () => {
          try {
            const response = await cloudcliApi.getFiles(ownerProject.projectId, {}, normalizedNode);
            if (response.ok) {
              const tree = (await response.json()) as WorkspaceFileTreeEntry[];
              const matchedPath = Array.isArray(tree) ? findMatchingFileInTree(tree, basename) : null;
              if (matchedPath) {
                openFilePanel(matchedPath, null, target.line, ownerProject, normalizedNode);
                return;
              }
            }
          } catch {
            // Fall through to opening the resolved path directly.
          }
          openFilePanel(cleanPath, null, target.line, ownerProject, normalizedNode);
        })();
        return;
      }

      if (!target.line && (explicitDirectory || looksExtensionless)) {
        void (async () => {
          try {
            const response = await cloudcliApi.browseFilesystem(cleanPath, false, normalizedNode);
            if (response.ok) {
              openRepoDrawer({ name: basename, path: cleanPath, nodeId: normalizedNode });
              return;
            }
          } catch {
            // Treat as a regular extensionless file (e.g. Makefile / Dockerfile) when directory check fails.
          }
          if (ownerProject) {
            openFilePanel(cleanPath, null, target.line, ownerProject, normalizedNode);
          }
        })();
        return;
      }

      if (ownerProject) {
        openFilePanel(cleanPath, null, target.line, ownerProject, normalizedNode);
      }
    },
    [openFilePanel, openRepoDrawer, readNodeContext, resolveProjectForAbsolutePath],
  );

  const openTaskFile = useCallback(
    (filePath: string, nodeId?: string) => {
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, selfId);
      const owner = resolveWorkbenchProject(normalizedNode);
      if (owner) {
        openFilePanel(resolveTaskFilePathForOwner(filePath, owner), null, null, owner, normalizedNode);
        return;
      }
      if (!isRemoteNode(normalizedNode, selfId)) return;

      void ensureRemoteWorkbenchProject(normalizedNode).then((remoteOwner) => {
        if (remoteOwner) {
          openFilePanel(resolveTaskFilePathForOwner(filePath, remoteOwner), null, null, remoteOwner, normalizedNode);
          return;
        }
        const fallbackRoot = deriveFallbackProjectRoot(filePath);
        const fallbackOwner: Project = {
          projectId: `workbench:${normalizedNode}`,
          path: fallbackRoot,
          fullPath: fallbackRoot,
          displayName: fallbackRoot.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'workbench',
        };
        openFilePanel(resolveTaskFilePathForOwner(filePath, fallbackOwner), null, null, fallbackOwner, normalizedNode);
      });
    },
    [ensureRemoteWorkbenchProject, openFilePanel, resolveWorkbenchProject],
  );

  const syncSessionTabTitle = useCallback(
    (options: { sessionId: string; title: string; provider?: LLMProvider; nodeId?: string }) => {
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(options.nodeId ?? activeNodeIdRef.current, selfId);
      const baseTitle = options.title.trim() || options.sessionId.slice(0, 12);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_RENAME_COMPANION_TERMINAL_EVENT, {
            detail: { sessionId: options.sessionId, title: baseTitle, nodeId: normalizedNode },
          }),
        );
      }
      const api = dockApiRef.current;
      if (!api) return;
      const resolvedTitle = formatNodeTabTitle(baseTitle, normalizedNode);

      const updatedPanelIds = new Set<string>();
      for (const panel of api.panels ?? []) {
        const panelParams = panel.params as Partial<TerminalDockParams> | undefined;
        const panelProvider = resolveSessionProvider(panelParams?.session);
        if (
          panelParams?.kind === 'terminal'
          && panelParams.session?.id === options.sessionId
          && normalizePeerId(panelParams.nodeId, selfId) === normalizedNode
          && (!options.provider || !panelProvider || panelProvider === options.provider)
        ) {
          if (panel.title !== resolvedTitle) {
            panel.api.setTitle(resolvedTitle);
          }
          if (panelParams.session) {
            panel.api.updateParameters({
              session: {
                ...panelParams.session,
                summary: baseTitle,
                name: baseTitle,
              },
            });
          }
          updatedPanelIds.add(panel.id);
        }
      }

      for (const [panelId, bound] of boundSessionsRef.current.entries()) {
        if (updatedPanelIds.has(panelId)) continue;
        if (bound.sessionId === options.sessionId && bound.nodeId === normalizedNode) {
          const panel = api.getPanel(panelId);
          if (panel) {
            if (panel.title !== resolvedTitle) {
              panel.api.setTitle(resolvedTitle);
            }
            updatedPanelIds.add(panelId);
          }
        }
      }
    },
    [formatNodeTabTitle],
  );

  const describeDockPanelRef = useRef(describeDockPanel);
  const syncSelectedTaskForPanelRef = useRef(syncSelectedTaskForPanel);
  const openSingletonPanelRef = useRef(openSingletonPanel);
  const reconcileDuplicateFileTabTitlesRef = useRef(reconcileDuplicateFileTabTitles);

  useEffect(() => {
    reconcileDuplicateFileTabTitlesRef.current = reconcileDuplicateFileTabTitles;
  }, [reconcileDuplicateFileTabTitles]);

  useEffect(() => {
    describeDockPanelRef.current = describeDockPanel;
  }, [describeDockPanel]);

  useEffect(() => {
    syncSelectedTaskForPanelRef.current = syncSelectedTaskForPanel;
  }, [syncSelectedTaskForPanel]);

  useEffect(() => {
    openSingletonPanelRef.current = openSingletonPanel;
  }, [openSingletonPanel]);

  const bindDockListeners = useCallback(
    (api: DockviewApi) => {
      for (const disposable of dockDisposablesRef.current) {
        disposable?.dispose?.();
      }
      dockDisposablesRef.current = [];

      const dRemove = api.onDidRemovePanel((panel) => {
        const killPanel = panelKillHandlersRef.current.get(panel.id);
        panelKillHandlersRef.current.delete(panel.id);
        const removedBound = boundSessionsRef.current.get(panel.id);
        boundSessionsRef.current.delete(panel.id);
        panelTaskMetaRef.current.delete(panel.id);
        const panelParams = panel.params as Partial<TerminalDockParams> | undefined;
        // Plain shell tabs kill their backend PTY on close; Agent session tabs detach cleanly to stay warm in the backend pool.
        if (panelParams?.kind === 'terminal' && panelParams.isPlainShell === true) {
          killPanel?.();
        }
        const selfId = selfPeerIdRef.current;
        const removedLocalSessionId =
          panelParams?.kind === 'terminal' && isLocalNode(panelParams.nodeId, selfId)
            ? (panelParams.session?.id
              ?? (removedBound && isLocalNode(removedBound.nodeId, selfId) ? removedBound.sessionId : undefined))
            : undefined;
        if (removedLocalSessionId && selectedSessionRef.current?.id === removedLocalSessionId) {
          lastOpenedSessionKeyRef.current = null;
        }
        if (panel.api?.component === 'file') {
          reconcileDuplicateFileTabTitlesRef.current();
        }
        if ((api.panels?.length ?? 0) === 0) {
          notifyActiveDockPanel({ component: 'home', panelId: null, sessionId: null, nodeId: null });
        }
      });

      const dActive = api.onDidActivePanelChange((activeEvent) => {
        const panel = activeEvent.panel;
        if (!panel) {
          notifyActiveDockPanel({ component: 'home', panelId: null, sessionId: null, nodeId: null });
          return;
        }
        notifyActiveDockPanel(describeDockPanelRef.current(panel));
        syncSelectedTaskForPanelRef.current(panel);
        if (panel.api.component !== 'terminal') return;
        const params = panel.params as Partial<TerminalDockParams> | undefined;
        if (!params || params.kind !== 'terminal' || !params.project) return;
        if (isRemoteNode(params.nodeId, selfPeerIdRef.current)) return;
        const bound = boundSessionsRef.current.get(panel.id);
        const activeSessionId = params.session?.id ?? bound?.sessionId;
        if (!activeSessionId) return;
        if (selectedSessionRef.current?.id === activeSessionId) return;

        const boundProvider = bound ? toSupportedProvider(bound.provider, 'claude') : undefined;
        let resolvedProject = params.project;
        let resolvedSession: ProjectSession = params.session ?? {
          id: activeSessionId,
          ...(boundProvider ? { provider: boundProvider, __provider: boundProvider } : {}),
          __projectId: params.project.projectId,
        };
        if (canReadLocalProjectsCache(params.nodeId)) {
          for (const candidateProject of projectsRef.current) {
            const matched = (candidateProject.sessions ?? []).find((item) => item.id === activeSessionId);
            if (matched) {
              const matchedProvider = resolveSessionProvider(matched, resolveSessionProvider(resolvedSession, boundProvider));
              resolvedProject = candidateProject;
              resolvedSession = matchedProvider
                ? { ...matched, provider: matchedProvider, __provider: matchedProvider }
                : matched;
              break;
            }
          }
        }
        lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${activeSessionId}`;
        onDockSessionFocusRef.current?.(resolvedProject, resolvedSession);
      });

      if (dRemove) dockDisposablesRef.current.push(dRemove);
      if (dActive) dockDisposablesRef.current.push(dActive);
    },
    [canReadLocalProjectsCache],
  );

  // StrictMode-safe Dockview listener lifecycle: dockview-react retains its API instance across React 18's
  // simulated unmount/remount without re-invoking `onReady`. Re-bind listeners on remount when the API is
  // still alive, and only clear `dockApiRef.current` if Dockview itself has disposed the instance.
  useEffect(() => {
    const api = dockApiRef.current as (DockviewApi & { isDisposed?: boolean }) | null;
    if (api && !api.isDisposed && dockDisposablesRef.current.length === 0) {
      bindDockListeners(api);
    }
    return () => {
      for (const disposable of dockDisposablesRef.current) {
        disposable?.dispose?.();
      }
      dockDisposablesRef.current = [];
      const currentApi = dockApiRef.current as (DockviewApi & { isDisposed?: boolean }) | null;
      if (currentApi?.isDisposed) {
        dockApiRef.current = null;
      }
    };
  }, [bindDockListeners]);

  const attachDockReady = useCallback(
    (
      event: DockviewReadyEvent,
      handlers: {
        openSessionPanel: (project: Project, session: ProjectSession, nodeId?: string, taskId?: string) => void;
        openNewTerminal: (options?: { direction?: 'within' | 'right' | 'below' }) => void;
      },
    ) => {
      dockApiRef.current = event.api;

      // FRIDAY v3.4.5 (#3): Strip any stale restored legacy top Dockview `terminal` panels on startup.
      const initialPanels = Array.isArray(event.api.panels) ? [...event.api.panels] : [];
      for (const panel of initialPanels) {
        if (panel?.api?.component === 'terminal') {
          try {
            panel.api.close?.();
          } catch {
            // Ignore already-closed panel.
          }
        }
      }

      bindDockListeners(event.api);

      const project = selectedProjectRef.current;
      const currentSession = selectedSessionRef.current;
      const currentNewSessionTrigger = newSessionTriggerRef.current;
      let openedInitialPanel = false;
      if (project && currentSession && (!currentSession.__projectId || currentSession.__projectId === project.projectId)) {
        lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${currentSession.id}`;
        handlers.openSessionPanel(project, currentSession);
        openedInitialPanel = true;
      } else if (project && currentNewSessionTrigger > 0) {
        lastNewSessionTriggerRef.current = currentNewSessionTrigger;
        handlers.openNewTerminal({ direction: 'within' });
        openedInitialPanel = true;
      }

      if (pendingSingletonPanelRef.current) {
        const pendingKey = pendingSingletonPanelRef.current;
        pendingSingletonPanelRef.current = null;
        openSingletonPanelRef.current(pendingKey);
      } else if (!openedInitialPanel) {
        notifyActiveDockPanel('home');
      }
    },
    [bindDockListeners],
  );

  return {
    workbenchProjectId,
    setSelectedTaskId,
    setFocusedTask,
    registerWorkspaceActions,
    dockApiRef,
    activeNodeIdRef,
    selfPeerIdRef,
    projectsRef,
    selectedProjectRef,
    selectedSessionRef,
    sessionSelectTriggerRef,
    onDockSessionFocusRef,
    lastNewSessionTriggerRef,
    lastOpenedSessionKeyRef,
    boundSessionsRef,
    panelTaskMetaRef,
    formatNodeTabTitle,
    readNodeContext,
    canReadLocalProjectsCache,
    resolveWorkbenchProject,
    resolveProjectForRepo,
    resolveFridayProject,
    resolveTaskDirProject,
    ensureRemoteWorkbenchProject,
    syncSelectedTaskForPanel,
    handlePanelFocus,
    handleRegisterPanelKill,
    handleSessionBound,
    handleOpenTerminalFile,
    openKanban,
    openQuotaBoard,
    openPokedexBoard,
    openGroupChat,
    openFilePanel,
    openTaskFile,
    syncSessionTabTitle,
    attachDockReady,
  };
}
