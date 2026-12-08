import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  DockviewReact,
  themeDracula,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent,
} from 'dockview-react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { GroupChatToggleButton, useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import type { TerminalFileLinkTarget } from '@/modules/shell';
import { useTasks } from '@/modules/tasks';
import { api as cloudcliApi } from '@/shared/api';
import { dispatchActiveDockPanel, type ActiveDockPanelState } from '@/shared/hooks/useActiveDockPanel';
import { useTheme } from '@/shared/context/ThemeContext';
import { isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import { getSessionTitle, resolveSessionProvider } from '@/shared/utils';
import type {
  AppTab,
  CodeEditorDiffInfo,
  LLMProvider,
  Project,
  ProjectSession,
  SettingsMainTab,
  WorkbenchTaskSessionBinding,
} from '@/shared/types';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import {
  DockActionsProvider,
  DockHeaderActions,
  DockWatermark,
  FileDockPanel,
  GROUP_CHAT_PANEL_ID,
  GroupChatDockPanel,
  KanbanDockPanel,
  POKEDEX_BOARD_PANEL_ID,
  PokedexBoardDockPanel,
  PokedexBoardDockTab,
  QUOTA_BOARD_PANEL_ID,
  QuotaBoardDockPanel,
  QuotaBoardDockTab,
  TEAM_BOARD_PANEL_ID,
  TeamBoardDockPanel,
  TeamBoardDockTab,
  TerminalDockPanel,
  type FileDockParams,
  type TerminalDockParams,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import '@/modules/project-workspace/workspaceDock.css';

type WorkspaceMainProps = {
  projects?: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onShowSettings: (tab?: SettingsMainTab) => void;
  newSessionTrigger: number;
  sessionSelectTrigger?: number;
  onProjectSelect: (project: Project) => void;
  onDockSessionFocus?: (project: Project, session: ProjectSession) => void;
  onProjectsRefresh: () => void;
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

const DOCK_COMPONENTS = {
  kanban: KanbanDockPanel,
  'team-board': TeamBoardDockPanel,
  'quota-board': QuotaBoardDockPanel,
  'pokedex-board': PokedexBoardDockPanel,
  groupChat: GroupChatDockPanel,
  terminal: TerminalDockPanel,
  file: FileDockPanel,
};

const DOCK_TAB_COMPONENTS = {
  'team-board': TeamBoardDockTab,
  'quota-board': QuotaBoardDockTab,
  'pokedex-board': PokedexBoardDockTab,
};

const EMPTY_PROJECTS: Project[] = [];

function normalizePathKey(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function joinNormalizedPath(baseDir: string, relativePath: string): string {
  const normalizedBase = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedRel = relativePath.replace(/\\/g, '/');
  const preserveTrailingSlash = normalizedRel.endsWith('/');

  const driveMatch = normalizedBase.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  const prefix = driveMatch ? driveMatch[1] : (normalizedBase.startsWith('//') ? '//' : '');
  const baseRemainder = driveMatch
    ? (driveMatch[2] ?? '')
    : normalizedBase.replace(/^\/+/, '');
  const segments = baseRemainder ? baseRemainder.split('/').filter(Boolean) : [];

  for (const part of normalizedRel.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0) segments.pop();
    } else {
      segments.push(part);
    }
  }

  const joined = prefix === '//'
    ? `//${segments.join('/')}`
    : `${prefix}/${segments.join('/')}`;
  return preserveTrailingSlash && !joined.endsWith('/') ? `${joined}/` : joined;
}

function isAbsoluteFilePath(filePath: string): boolean {
  return /^([A-Za-z]:\/|\/\/|\/)/.test(filePath);
}

function deriveFallbackProjectRoot(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/');
  const workbenchDriveMatch = normalized.match(/^([A-Za-z]:\/workbench)(?:\/|$)/i);
  if (workbenchDriveMatch) return workbenchDriveMatch[1];
  const driveTopDirMatch = normalized.match(/^([A-Za-z]:\/[^/]+)(?:\/|$)/);
  if (driveTopDirMatch) return driveTopDirMatch[1];
  const driveRootMatch = normalized.match(/^([A-Za-z]:\/)/);
  if (driveRootMatch) return driveRootMatch[1];
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash > 0 ? normalized.slice(0, lastSlash) : 'workbench';
}

function resolveTaskFilePathForOwner(filePath: string, owner: Project): string {
  const trimmed = filePath.trim();
  if (!trimmed) return filePath;
  const normalized = trimmed.replace(/\\/g, '/');
  if (isAbsoluteFilePath(normalized) || normalized === '~' || normalized.startsWith('~/')) {
    return filePath;
  }
  const ownerRoot = (owner.fullPath || owner.path || '').trim();
  if (!ownerRoot) return filePath;
  return joinNormalizedPath(ownerRoot, normalized);
}

function filePanelId(projectId: string | undefined, filePath: string, nodeId?: string): string {
  const normalizedNode = normalizeNodeId(nodeId);
  const nodeSegment = normalizedNode === LOCAL_NODE_ID ? '' : `${normalizedNode}:`;
  return `file:${nodeSegment}${projectId || 'local'}:${normalizePathKey(filePath)}`;
}

function sessionPanelId(session: ProjectSession, nodeId?: string): string {
  const normalizedNode = normalizeNodeId(nodeId);
  return normalizedNode === LOCAL_NODE_ID ? `session:${session.id}` : `session:${normalizedNode}:${session.id}`;
}

function toSupportedProvider(provider: string): LLMProvider {
  if (provider === 'codex' || provider === 'agy' || provider === 'claude' || provider === 'cursor') {
    return provider;
  }
  return 'claude';
}

function notifyActiveDockPanel(panel: ActiveDockPanelState | string | undefined): void {
  if (!panel) return;
  if (typeof panel === 'string') {
    dispatchActiveDockPanel({ component: panel, panelId: null, sessionId: null, nodeId: null });
    return;
  }
  dispatchActiveDockPanel(panel);
}

/** Rendered by ProjectMainRegion to provide a freely splittable dockview canvas of Kanban, terminals and file previews. */
function WorkspaceMain({
  projects = EMPTY_PROJECTS,
  selectedProject,
  selectedSession,
  isMobile,
  onMenuClick,
  isLoading,
  onShowSettings,
  newSessionTrigger,
  sessionSelectTrigger = 0,
  onDockSessionFocus,
}: WorkspaceMainProps) {
  const { isDarkMode } = useTheme();
  const { activeNodeId, getNodeLabel } = useNodes();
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
    bindSession,
    registerWorkspaceActions,
  } = useTasks();

  const dockApiRef = useRef<DockviewApi | null>(null);
  const tasksRef = useRef(tasks);
  const activeNodeIdRef = useRef(activeNodeId);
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
  // Maps newly created terminal panel IDs to the native session ID once the CLI reports it.
  const boundSessionsRef = useRef(new Map<string, { sessionId: string; provider: string; nodeId: string }>());
  // Maps task/agent-launched terminal panel IDs to their owning task/agent metadata for automatic session binding.
  const panelTaskMetaRef = useRef(
    new Map<string, { taskId?: string; nodeId: string; agentId?: string; cwd?: string }>(),
  );
  // Maps open terminal panel IDs to their WebSocket kill callbacks so closing a tab terminates its PTY.
  const panelKillHandlersRef = useRef(new Map<string, () => void>());
  // Caches lazily fetched remote workbench projects so cross-node file opens work even before visiting that node.
  const remoteWorkbenchProjectsRef = useRef(new Map<string, Project>());
  const remoteWorkbenchFetchRef = useRef(new Map<string, Promise<Project | null>>());
  const terminalSeqRef = useRef(0);

  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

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

  const formatNodeTabTitle = useCallback(
    (baseTitle: string, nodeId?: string): string => {
      const normalized = normalizeNodeId(nodeId);
      if (normalized === LOCAL_NODE_ID) return baseTitle;
      return `[${getNodeLabel(normalized)}] ${baseTitle}`;
    },
    [getNodeLabel],
  );

  const readNodeContext = useCallback(
    (nodeId?: string) => {
      const normalized = normalizeNodeId(nodeId);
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
      if (!getNodeSnapshot || normalized === normalizeNodeId(activeNodeIdRef.current)) {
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

  const resolveWorkbenchProject = useCallback((nodeId?: string): Project | null => {
    const normalizedNode = normalizeNodeId(nodeId);
    const nodeCtx = readNodeContext(normalizedNode);
    const root = nodeCtx.workbenchRoot;
    const wbProjectId = nodeCtx.workbenchProjectId;

    if (isRemoteNodeId(normalizedNode)) {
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

    const allProjects = projectsRef.current;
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
    return selectedProjectRef.current;
  }, [readNodeContext]);

  const resolveProjectForRepo = useCallback(
    (repoName?: string, nodeId?: string): Project | null => {
      const normalizedNode = normalizeNodeId(nodeId);
      const nodeCtx = readNodeContext(normalizedNode);
      const trimmed = repoName?.trim();
      if (!trimmed) {
        return resolveWorkbenchProject(normalizedNode) ?? (isRemoteNodeId(normalizedNode) ? null : selectedProjectRef.current);
      }

      const repoInfo = nodeCtx.availableRepos.find(
        (repo) => repo.name.toLowerCase() === trimmed.toLowerCase(),
      );
      const root = nodeCtx.workbenchRoot;
      const expectedPath = repoInfo?.path ?? (root ? `${root.replace(/[\\/]+$/, '')}/${trimmed}` : '');
      const expectedKey = expectedPath ? normalizePathKey(expectedPath) : '';

      if (!isRemoteNodeId(normalizedNode)) {
        const allProjects = projectsRef.current;
        const matched = allProjects.find((item) => {
          const itemPath = normalizePathKey(item.fullPath || item.path || '');
          if (expectedKey && itemPath === expectedKey) return true;
          return item.displayName.toLowerCase() === trimmed.toLowerCase();
        });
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

      return resolveWorkbenchProject(normalizedNode) ?? (isRemoteNodeId(normalizedNode) ? null : selectedProjectRef.current);
    },
    [readNodeContext, resolveWorkbenchProject],
  );

  const resolveTaskForPanel = useCallback(
    (panel: { id: string; api?: { component?: string }; params?: unknown } | null | undefined): { taskId: string; nodeId: string } | null => {
      if (!panel) return null;
      const component = panel.api?.component;
      if (component === 'terminal') {
        const params = panel.params as Partial<TerminalDockParams> | undefined;
        const explicitMeta = panelTaskMetaRef.current.get(panel.id);
        const panelNodeId = normalizeNodeId(explicitMeta?.nodeId ?? params?.nodeId);
        const explicitTaskId = explicitMeta?.taskId ?? params?.taskId;
        if (explicitTaskId) {
          return { taskId: explicitTaskId, nodeId: explicitTaskId === '_friday' ? LOCAL_NODE_ID : panelNodeId };
        }
        const bound = boundSessionsRef.current.get(panel.id);
        const activeSessionId = params?.session?.id ?? bound?.sessionId;
        if (!activeSessionId) return null;
        const nodeTasks = readNodeContext(panelNodeId).tasks;
        const matchedTask = nodeTasks.find((task) => task.sessions.some((s) => s.id === activeSessionId));
        return matchedTask ? { taskId: matchedTask.id, nodeId: matchedTask.id === '_friday' ? LOCAL_NODE_ID : panelNodeId } : null;
      }
      if (component === 'file') {
        const params = panel.params as Partial<FileDockParams> | undefined;
        const filePath = params?.file?.path;
        if (!filePath) return null;
        const panelNodeId = normalizeNodeId(params?.nodeId ?? params?.file?.nodeId);
        const fileKey = normalizePathKey(filePath);
        const nodeTasks = readNodeContext(panelNodeId).tasks;
        const matchedTask = nodeTasks.find((task) => {
          const readmeKey = normalizePathKey(task.readmePath);
          const taskDirKey = normalizePathKey(task.taskDir);
          return fileKey === readmeKey || fileKey === taskDirKey || fileKey.startsWith(`${taskDirKey}/`);
        });
        return matchedTask ? { taskId: matchedTask.id, nodeId: matchedTask.id === '_friday' ? LOCAL_NODE_ID : panelNodeId } : null;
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
        const nodeId = normalizeNodeId(bound?.nodeId ?? explicitMeta?.nodeId ?? params?.nodeId);
        return {
          component: 'terminal',
          panelId: panel.id,
          sessionId,
          nodeId,
        };
      }
      if (component === 'file') {
        const params = panel.params as Partial<FileDockParams> | undefined;
        const nodeId = normalizeNodeId(params?.nodeId ?? params?.file?.nodeId);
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
      const targetNodeId = normalizeNodeId(taskMeta?.nodeId ?? previous?.nodeId);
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
                provider: toSupportedProvider(provider),
                ...(boundCwd ? { launchCwd: boundCwd } : {}),
              },
              isRemoteNodeId(targetNodeId) ? targetNodeId : undefined,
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

        if (taskMeta?.taskId && taskMeta.taskId !== taskMeta.agentId) {
          void bindSession(taskMeta.taskId, {
            provider: toSupportedProvider(provider),
            id: sessionId,
          }, targetNodeId).catch((err: unknown) => {
            console.error('[WorkspaceMain] Failed to bind terminal session to task:', err);
          });
        }
      }
    },
    [bindSession],
  );

  const openKanban = useCallback(() => {
    const api = dockApiRef.current;
    if (!api) return;

    const existing = api.getPanel('kanban');
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: 'kanban', panelId: 'kanban', sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: 'kanban',
      component: 'kanban',
      title: '任务看板',
      position: referenceGroup ? { referenceGroup: referenceGroup.id } : undefined,
    });
    notifyActiveDockPanel({ component: 'kanban', panelId: 'kanban', sessionId: null, nodeId: null });
  }, []);

  const openTeamBoard = useCallback(() => {
    const api = dockApiRef.current;
    if (!api) return;

    const existing = api.getPanel(TEAM_BOARD_PANEL_ID);
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: 'team-board', panelId: TEAM_BOARD_PANEL_ID, sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: TEAM_BOARD_PANEL_ID,
      component: 'team-board',
      tabComponent: 'team-board',
      title: '团队看板',
      position: referenceGroup ? { referenceGroup: referenceGroup.id } : undefined,
    });
    notifyActiveDockPanel({ component: 'team-board', panelId: TEAM_BOARD_PANEL_ID, sessionId: null, nodeId: null });
  }, []);

  const openQuotaBoard = useCallback(() => {
    const api = dockApiRef.current;
    if (!api) return;

    const existing = api.getPanel(QUOTA_BOARD_PANEL_ID);
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: 'quota-board', panelId: QUOTA_BOARD_PANEL_ID, sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: QUOTA_BOARD_PANEL_ID,
      component: 'quota-board',
      tabComponent: 'quota-board',
      title: '额度',
      position: referenceGroup ? { referenceGroup: referenceGroup.id } : undefined,
    });
    notifyActiveDockPanel({ component: 'quota-board', panelId: QUOTA_BOARD_PANEL_ID, sessionId: null, nodeId: null });
  }, []);

  const openPokedexBoard = useCallback(() => {
    const api = dockApiRef.current;
    if (!api) return;

    const existing = api.getPanel(POKEDEX_BOARD_PANEL_ID);
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: 'pokedex-board', panelId: POKEDEX_BOARD_PANEL_ID, sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: POKEDEX_BOARD_PANEL_ID,
      component: 'pokedex-board',
      tabComponent: 'pokedex-board',
      title: '精灵图鉴',
      position: referenceGroup ? { referenceGroup: referenceGroup.id } : undefined,
    });
    notifyActiveDockPanel({ component: 'pokedex-board', panelId: POKEDEX_BOARD_PANEL_ID, sessionId: null, nodeId: null });
  }, []);

  const groupChat = useGroupChatOptional();
  const registerOpenGroupChatPanel = groupChat?.registerOpenGroupChatPanel;
  const pendingOpenGroupChatRef = useRef(false);

  const openGroupChat = useCallback(() => {
    const api = dockApiRef.current;
    if (!api) {
      pendingOpenGroupChatRef.current = true;
      return;
    }

    const existing = api.getPanel(GROUP_CHAT_PANEL_ID);
    if (existing) {
      existing.api.setActive();
      notifyActiveDockPanel({ component: 'groupChat', panelId: GROUP_CHAT_PANEL_ID, sessionId: null, nodeId: null });
      return;
    }

    const referenceGroup = api.activeGroup ?? api.groups[0];
    api.addPanel({
      id: GROUP_CHAT_PANEL_ID,
      component: 'groupChat',
      title: '聊天',
      position: referenceGroup ? { referenceGroup: referenceGroup.id, index: 0 } : undefined,
    });
    notifyActiveDockPanel({ component: 'groupChat', panelId: GROUP_CHAT_PANEL_ID, sessionId: null, nodeId: null });
  }, []);

  useEffect(() => {
    if (!registerOpenGroupChatPanel) return undefined;
    return registerOpenGroupChatPanel(openGroupChat);
  }, [openGroupChat, registerOpenGroupChatPanel]);

  const resolveFridayProject = useCallback((): Project | null => {
    const workbenchProject = resolveWorkbenchProject(LOCAL_NODE_ID);
    if (!workbenchProject) return null;
    const localCtx = readNodeContext(LOCAL_NODE_ID);
    const baseRoot = (localCtx.workbenchRoot || workbenchProject.fullPath || workbenchProject.path || '').replace(/[\\/]+$/, '');
    if (!baseRoot) return workbenchProject;
    const fridayPath = `${baseRoot}/tasks/_friday`;
    const matched = projectsRef.current.find(
      (item) => normalizePathKey(item.fullPath || item.path || '') === normalizePathKey(fridayPath),
    );
    if (matched) return matched;
    return {
      ...workbenchProject,
      path: fridayPath,
      fullPath: fridayPath,
      displayName: '星期五',
    };
  }, [readNodeContext, resolveWorkbenchProject]);

  const openFilePanel = useCallback(
    (
      filePath: string,
      diffInfo: CodeEditorDiffInfo | null = null,
      line: number | null = null,
      fileProject?: Project,
      nodeId?: string,
    ) => {
      const api = dockApiRef.current;
      const normalizedNode = normalizeNodeId(nodeId);
      const owner = fileProject
        ?? resolveWorkbenchProject(normalizedNode)
        ?? (isRemoteNodeId(normalizedNode) ? null : selectedProjectRef.current);
      if (!api || !owner) return false;

      const normalizedPath = filePath.replace(/\\/g, '/');
      const fileName = normalizedPath.split('/').pop() || filePath;
      const tabTitle = formatNodeTabTitle(fileName, normalizedNode);
      const projectId = owner.projectId;
      const projectPath = owner.fullPath || owner.path;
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

      const existing = api.getPanel(id);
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
        notifyActiveDockPanel({ component: 'file', panelId: id, sessionId: null, nodeId: normalizedNode });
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
      notifyActiveDockPanel({ component: 'file', panelId: id, sessionId: null, nodeId: normalizedNode });
      syncSelectedTaskForPanel({
        id,
        api: { component: 'file' },
        params: { kind: 'file', file: fileData, projectPath, nodeId: normalizedNode },
      });
      return true;
    },
    [formatNodeTabTitle, handlePanelFocus, resolveWorkbenchProject, syncSelectedTaskForPanel],
  );

  const resolveProjectForAbsolutePath = useCallback(
    (absolutePath: string, fallbackProject?: Project, nodeId?: string): Project | null => {
      const normalizedNode = normalizeNodeId(nodeId);
      if (isRemoteNodeId(normalizedNode)) {
        if (fallbackProject?.projectId) return fallbackProject;
        return resolveWorkbenchProject(normalizedNode);
      }

      const targetKey = normalizePathKey(absolutePath);
      let bestMatch: Project | null = null;
      let bestLength = -1;

      for (const candidate of projectsRef.current) {
        const candidatePath = candidate.fullPath || candidate.path || '';
        if (!candidatePath) continue;
        const candidateKey = normalizePathKey(candidatePath);
        if (
          (targetKey === candidateKey || targetKey.startsWith(`${candidateKey}/`))
          && candidateKey.length > bestLength
        ) {
          bestMatch = candidate;
          bestLength = candidateKey.length;
        }
      }

      if (bestMatch) return bestMatch;
      if (fallbackProject?.projectId) return fallbackProject;
      return resolveWorkbenchProject(LOCAL_NODE_ID) ?? selectedProjectRef.current;
    },
    [resolveWorkbenchProject],
  );

  const handleOpenTerminalFile = useCallback(
    (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => {
      const rawPath = target.path.trim().replace(/\\/g, '/');
      if (!rawPath) return;

      const normalizedNode = normalizeNodeId(sourceNodeId);
      const nodeCtx = readNodeContext(normalizedNode);
      const wbRoot = (nodeCtx.workbenchRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const sourceRoot = (sourceProject.fullPath || sourceProject.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const isWindowsWorkbench = /^[A-Za-z]:\//.test(wbRoot || sourceRoot);

      let resolvedPath = rawPath;
      if (isWindowsWorkbench && /^\/([A-Za-z])\/(.+)$/.test(rawPath)) {
        // Normalize Git Bash / MSYS paths like `/d/workbench/foo.ts` to `D:/workbench/foo.ts`.
        resolvedPath = rawPath.replace(/^\/([A-Za-z])\//, (_, drive: string) => `${drive.toUpperCase()}:/`);
      } else if (!isAbsoluteFilePath(rawPath)) {
        const cleaned = rawPath.replace(/^\.\//, '');
        const firstSegment = cleaned.split('/')[0]?.toLowerCase() ?? '';
        const matchesWorkbenchRepo = Boolean(wbRoot)
          && !cleaned.startsWith('../')
          && (firstSegment === 'tasks'
            || nodeCtx.availableRepos.some((repo) => repo.name.toLowerCase() === firstSegment));
        const baseDir = matchesWorkbenchRepo ? wbRoot : (sourceRoot || wbRoot);
        if (baseDir) {
          resolvedPath = joinNormalizedPath(baseDir, rawPath);
        }
      }

      const explicitDirectory = resolvedPath.endsWith('/');
      const cleanPath = /^[A-Za-z]:\/$/.test(resolvedPath)
        ? resolvedPath
        : resolvedPath.replace(/\/+$/, '');
      const basename = cleanPath.split('/').pop() || cleanPath;
      const ownerProject = resolveProjectForAbsolutePath(cleanPath, sourceProject, normalizedNode);

      // Bare filename with line reference (e.g. `useShellTerminal.ts:269`): resolve against project file tree when not at root.
      const isBareFilename = !rawPath.includes('/');
      if (isBareFilename && ownerProject?.projectId && !explicitDirectory) {
        void (async () => {
          try {
            const response = await cloudcliApi.getFiles(ownerProject.projectId, {}, normalizedNode);
            if (response.ok) {
              type TreeEntry = { type: 'file' | 'directory'; name: string; path: string; children?: TreeEntry[] };
              const tree = (await response.json()) as TreeEntry[];
              const targetLower = basename.toLowerCase();
              const findFile = (nodes: TreeEntry[]): string | null => {
                for (const node of nodes) {
                  if (node.type === 'file' && node.name.toLowerCase() === targetLower) return node.path;
                  if (node.children?.length) {
                    const nested = findFile(node.children);
                    if (nested) return nested;
                  }
                }
                return null;
              };
              const matchedPath = Array.isArray(tree) ? findFile(tree) : null;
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

      const looksExtensionless = !/\.[A-Za-z0-9]{1,12}$/.test(basename);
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

  const openNewTerminal = useCallback(
    (options?: {
      groupId?: string;
      direction?: 'within' | 'right' | 'below';
      isPlainShell?: boolean;
      project?: Project;
      initialProvider?: LLMProvider;
      taskId?: string;
      nodeId?: string;
      agentId?: string;
      cwd?: string;
      label?: string;
    }) => {
      const api = dockApiRef.current;
      const normalizedNode = options?.taskId === '_friday'
        ? LOCAL_NODE_ID
        : normalizeNodeId(options?.nodeId ?? activeNodeIdRef.current);
      const project = options?.project
        ?? resolveWorkbenchProject(normalizedNode)
        ?? (isRemoteNodeId(normalizedNode) ? null : selectedProjectRef.current);
      if (!api || !project) return;

      terminalSeqRef.current += 1;
      const terminalId = `term-${Date.now()}-${terminalSeqRef.current}`;
      const id = `terminal:${terminalId}`;
      const isPlainShell = Boolean(options?.isPlainShell);
      const providerLabel = options?.initialProvider ? options.initialProvider.toUpperCase() : 'CLI';
      const customLabel = options?.label?.trim();
      const baseTitle = customLabel
        ? customLabel
        : isPlainShell
          ? `Shell · ${project.displayName}`
          : `${providerLabel} · ${project.displayName}`;
      const title = formatNodeTabTitle(baseTitle, normalizedNode);

      if ((options?.taskId || options?.agentId) && !isPlainShell) {
        panelTaskMetaRef.current.set(id, {
          ...(options?.taskId ? { taskId: options.taskId } : {}),
          nodeId: normalizedNode,
          ...(options?.agentId ? { agentId: options.agentId } : {}),
          ...(options?.cwd ? { cwd: options.cwd } : {}),
        });
      }

      const referenceGroup = options?.groupId
        ? api.getGroup(options.groupId)
        : (api.activeGroup ?? api.groups[0]);
      // Open inside the currently focused pane unless the caller explicitly requests a split direction.
      const direction = options?.direction ?? 'within';
      const position = referenceGroup
        ? direction === 'within'
          ? { referenceGroup: referenceGroup.id }
          : { referenceGroup: referenceGroup.id, direction }
        : undefined;

      const params: TerminalDockParams = {
        kind: 'terminal',
        project,
        session: null,
        newSessionTrigger: Math.max(1, lastNewSessionTriggerRef.current + 1),
        terminalId,
        nodeId: normalizedNode,
        initialProvider: options?.initialProvider,
        isPlainShell,
        taskId: options?.taskId,
        onPanelFocus: handlePanelFocus,
        onSessionBound: handleSessionBound,
        onRegisterKill: handleRegisterPanelKill,
        onOpenFile: handleOpenTerminalFile,
      };

      api.addPanel({
        id,
        component: 'terminal',
        title,
        params,
        position,
      });
      notifyActiveDockPanel({ component: 'terminal', panelId: id, sessionId: null, nodeId: normalizedNode });
      if (options?.taskId) {
        if (setFocusedTask) setFocusedTask(options.taskId, normalizedNode);
        else setSelectedTaskId(options.taskId);
      }
    },
    [
      formatNodeTabTitle,
      handleOpenTerminalFile,
      handlePanelFocus,
      handleRegisterPanelKill,
      handleSessionBound,
      resolveWorkbenchProject,
      setFocusedTask,
      setSelectedTaskId,
    ],
  );

  const openSessionPanel = useCallback(
    (project: Project, session: ProjectSession, nodeId?: string, taskId?: string) => {
      const api = dockApiRef.current;
      if (!api) return;

      const resolvedProvider = resolveSessionProvider(session);
      const normalizedSession: ProjectSession = resolvedProvider
        ? { ...session, provider: resolvedProvider, __provider: resolvedProvider }
        : session;
      const normalizedNode = taskId === '_friday' ? LOCAL_NODE_ID : normalizeNodeId(nodeId);
      const baseTitle = getSessionTitle(normalizedSession) || `${resolvedProvider ?? 'CLI'} · ${project.displayName}`;
      const resolvedTitle = formatNodeTabTitle(baseTitle, normalizedNode);

      // Reuse an existing panel if this session is already open on the same node under any provider alias or fresh terminal tab.
      const panelKey = sessionPanelId(normalizedSession, normalizedNode);
      const existingById = api.getPanel(panelKey);
      if (existingById) {
        if (resolvedTitle && existingById.title !== resolvedTitle) {
          existingById.api.setTitle(resolvedTitle);
        }
        existingById.api.setActive();
        notifyActiveDockPanel({
          component: 'terminal',
          panelId: existingById.id,
          sessionId: normalizedSession.id,
          nodeId: normalizedNode,
        });
        syncSelectedTaskForPanel(existingById);
        return;
      }

      for (const panel of api.panels ?? []) {
        const panelParams = panel.params as Partial<TerminalDockParams> | undefined;
        if (
          panelParams?.kind === 'terminal'
          && panelParams.session?.id === normalizedSession.id
          && normalizeNodeId(panelParams.nodeId) === normalizedNode
        ) {
          if (resolvedTitle && panel.title !== resolvedTitle) {
            panel.api.setTitle(resolvedTitle);
          }
          panel.api.setActive();
          notifyActiveDockPanel({
            component: 'terminal',
            panelId: panel.id,
            sessionId: normalizedSession.id,
            nodeId: normalizedNode,
          });
          syncSelectedTaskForPanel(panel);
          return;
        }
      }

      for (const [panelId, bound] of boundSessionsRef.current.entries()) {
        if (bound.sessionId === normalizedSession.id && bound.nodeId === normalizedNode) {
          const panel = api.getPanel(panelId);
          if (panel) {
            if (resolvedTitle && panel.title !== resolvedTitle) {
              panel.api.setTitle(resolvedTitle);
            }
            panel.api.setActive();
            notifyActiveDockPanel({
              component: 'terminal',
              panelId: panel.id,
              sessionId: normalizedSession.id,
              nodeId: normalizedNode,
            });
            syncSelectedTaskForPanel(panel);
            return;
          }
          boundSessionsRef.current.delete(panelId);
        }
      }

      const referenceGroup = api.activeGroup ?? api.groups[0];
      // Always open inside the currently focused pane without auto-splitting.
      const position = referenceGroup ? { referenceGroup: referenceGroup.id } : undefined;

      const owningTaskId = taskId ?? readNodeContext(normalizedNode).tasks.find(
        (task) => task.sessions.some((s) => s.id === normalizedSession.id),
      )?.id;

      const params: TerminalDockParams = {
        kind: 'terminal',
        project,
        session: normalizedSession,
        newSessionTrigger: 0,
        terminalId: '',
        nodeId: normalizedNode,
        taskId: owningTaskId,
        onPanelFocus: handlePanelFocus,
        onSessionBound: handleSessionBound,
        onRegisterKill: handleRegisterPanelKill,
        onOpenFile: handleOpenTerminalFile,
      };

      api.addPanel({
        id: panelKey,
        component: 'terminal',
        title: resolvedTitle,
        params,
        position,
      });
      notifyActiveDockPanel({
        component: 'terminal',
        panelId: panelKey,
        sessionId: normalizedSession.id,
        nodeId: normalizedNode,
      });
      if (owningTaskId) {
        if (setFocusedTask) setFocusedTask(owningTaskId, normalizedNode);
        else setSelectedTaskId(owningTaskId);
      }
    },
    [
      formatNodeTabTitle,
      handleOpenTerminalFile,
      handlePanelFocus,
      handleRegisterPanelKill,
      handleSessionBound,
      readNodeContext,
      setFocusedTask,
      setSelectedTaskId,
      syncSelectedTaskForPanel,
    ],
  );

  const ensureRemoteWorkbenchProject = useCallback(
    async (nodeId: string): Promise<Project | null> => {
      const normalizedNode = normalizeNodeId(nodeId);
      const cached = resolveWorkbenchProject(normalizedNode);
      if (cached) return cached;
      if (!isRemoteNodeId(normalizedNode)) return null;

      const inflight = remoteWorkbenchFetchRef.current.get(normalizedNode);
      if (inflight) return inflight;

      const fetchPromise = (async () => {
        try {
          const response = await cloudcliApi.tasks.list(normalizedNode);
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

  const openTaskFile = useCallback(
    (filePath: string, nodeId?: string) => {
      const normalizedNode = normalizeNodeId(nodeId ?? activeNodeIdRef.current);
      const owner = resolveWorkbenchProject(normalizedNode);
      if (owner) {
        openFilePanel(resolveTaskFilePathForOwner(filePath, owner), null, null, owner, normalizedNode);
        return;
      }
      if (!isRemoteNodeId(normalizedNode)) return;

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

  const openTaskSession = useCallback(
    (binding: WorkbenchTaskSessionBinding, preferredRepo?: string, taskId?: string, nodeId?: string) => {
      const isFridayTask = taskId === '_friday';
      const normalizedNode = isFridayTask ? LOCAL_NODE_ID : normalizeNodeId(nodeId ?? activeNodeIdRef.current);
      const fridayProject = isFridayTask ? resolveFridayProject() : null;

      if (!isRemoteNodeId(normalizedNode)) {
        for (const project of projectsRef.current) {
          const matched = (project.sessions ?? []).find((session) => {
            const sessionProvider = resolveSessionProvider(session);
            return session.id === binding.id && (!sessionProvider || sessionProvider === binding.provider);
          });
          if (matched) {
            const targetProject = fridayProject ?? project;
            const resolvedProvider = resolveSessionProvider(matched, binding.provider) ?? binding.provider;
            const customLabel = binding.label?.trim();
            const normalizedMatched: ProjectSession = {
              ...matched,
              ...(customLabel ? { summary: customLabel, name: customLabel } : {}),
              provider: resolvedProvider,
              __provider: resolvedProvider,
            };
            lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${normalizedMatched.id}`;
            openSessionPanel(targetProject, normalizedMatched, LOCAL_NODE_ID, taskId);
            onDockSessionFocusRef.current?.(targetProject, normalizedMatched);
            return;
          }
        }
      }

      const openWithOwner = (owner: Project) => {
        const fallbackSession: ProjectSession = {
          id: binding.id,
          provider: binding.provider,
          __provider: binding.provider,
          __projectId: owner.projectId,
          summary: binding.label || binding.id,
        };
        if (!isRemoteNodeId(normalizedNode)) {
          lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${fallbackSession.id}`;
        }
        openSessionPanel(owner, fallbackSession, normalizedNode, taskId);
        if (!isRemoteNodeId(normalizedNode)) {
          onDockSessionFocusRef.current?.(owner, fallbackSession);
        }
      };

      const owner = fridayProject ?? resolveProjectForRepo(preferredRepo, normalizedNode);
      if (owner) {
        openWithOwner(owner);
        return;
      }

      if (!isRemoteNodeId(normalizedNode)) return;

      void ensureRemoteWorkbenchProject(normalizedNode).then((remoteOwner) => {
        const trimmedRepo = preferredRepo?.trim();
        if (remoteOwner) {
          if (trimmedRepo) {
            const baseRoot = (remoteOwner.fullPath || remoteOwner.path || '').replace(/[\\/]+$/, '');
            const repoPath = isAbsoluteFilePath(trimmedRepo.replace(/\\/g, '/'))
              ? trimmedRepo
              : (baseRoot ? `${baseRoot}/${trimmedRepo}` : trimmedRepo);
            openWithOwner({
              ...remoteOwner,
              path: repoPath,
              fullPath: repoPath,
              displayName: trimmedRepo,
            });
            return;
          }
          openWithOwner(remoteOwner);
          return;
        }

        const fallbackDisplayName = trimmedRepo || 'workbench';
        const fallbackOwner: Project = {
          projectId: `workbench:${normalizedNode}`,
          path: fallbackDisplayName,
          fullPath: fallbackDisplayName,
          displayName: fallbackDisplayName,
        };
        openWithOwner(fallbackOwner);
      });
    },
    [ensureRemoteWorkbenchProject, openSessionPanel, resolveFridayProject, resolveProjectForRepo],
  );

  const resolveTaskDirProject = useCallback(
    (taskId: string, nodeId: string): Project | null => {
      const normalizedNode = normalizeNodeId(nodeId);
      const nodeCtx = readNodeContext(normalizedNode);
      const task = nodeCtx.tasks.find((item) => item.id === taskId);
      const taskDir = task?.taskDir?.trim();
      if (!taskDir) return null;
      const workbenchProject = resolveWorkbenchProject(normalizedNode);
      if (!workbenchProject) return null;
      if (!isRemoteNodeId(normalizedNode)) {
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
    [readNodeContext, resolveWorkbenchProject],
  );

  const launchTaskTerminal = useCallback(
    (options: {
      taskId: string;
      repoName?: string;
      provider?: LLMProvider;
      isPlainShell?: boolean;
      nodeId?: string;
      agentId?: string;
      cwd?: string;
      label?: string;
    }) => {
      const normalizedNode = options.taskId === '_friday'
        ? LOCAL_NODE_ID
        : normalizeNodeId(options.nodeId ?? activeNodeIdRef.current);
      const explicitCwd = options.cwd?.trim();
      let targetProject: Project | null = null;

      if (explicitCwd) {
        const matchedLocal = !isRemoteNodeId(normalizedNode)
          ? projectsRef.current.find(
              (item) => normalizePathKey(item.fullPath || item.path || '') === normalizePathKey(explicitCwd),
            )
          : undefined;
        const baseProject = matchedLocal
          ?? resolveWorkbenchProject(normalizedNode)
          ?? (!isRemoteNodeId(normalizedNode) ? selectedProjectRef.current : null);
        const leafName = explicitCwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop()
          || options.agentId
          || options.taskId;
        targetProject = {
          ...(baseProject ?? {
            projectId: `agent:${normalizedNode}:${options.agentId || options.taskId}`,
            name: options.label?.trim() || leafName,
          }),
          path: explicitCwd,
          fullPath: explicitCwd,
          displayName: options.label?.trim() || leafName,
        };
      } else {
        targetProject = options.repoName
          ? resolveProjectForRepo(options.repoName, normalizedNode)
          : options.taskId === '_friday'
            ? resolveFridayProject()
            : (resolveTaskDirProject(options.taskId, normalizedNode) ?? resolveProjectForRepo(undefined, normalizedNode));
      }

      if (!targetProject) return;
      openNewTerminal({
        project: targetProject,
        initialProvider: options.provider,
        isPlainShell: options.isPlainShell,
        taskId: options.taskId,
        nodeId: normalizedNode,
        ...(options.agentId ? { agentId: options.agentId } : {}),
        ...(explicitCwd ? { cwd: explicitCwd } : {}),
        ...(options.label ? { label: options.label } : {}),
      });
    },
    [openNewTerminal, resolveFridayProject, resolveProjectForRepo, resolveTaskDirProject, resolveWorkbenchProject],
  );

  const syncSessionTabTitle = useCallback(
    (options: { sessionId: string; title: string; provider?: LLMProvider; nodeId?: string }) => {
      const api = dockApiRef.current;
      if (!api) return;
      const normalizedNode = normalizeNodeId(options.nodeId ?? activeNodeIdRef.current);
      const baseTitle = options.title.trim() || options.sessionId.slice(0, 12);
      const resolvedTitle = formatNodeTabTitle(baseTitle, normalizedNode);

      const updatedPanelIds = new Set<string>();
      for (const panel of api.panels ?? []) {
        const panelParams = panel.params as Partial<TerminalDockParams> | undefined;
        const panelProvider = resolveSessionProvider(panelParams?.session);
        if (
          panelParams?.kind === 'terminal'
          && panelParams.session?.id === options.sessionId
          && normalizeNodeId(panelParams.nodeId) === normalizedNode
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

  const openPlainShellTerminal = useCallback(() => {
    openNewTerminal({ direction: 'within', isPlainShell: true });
  }, [openNewTerminal]);

  useEffect(() => {
    return registerWorkspaceActions({
      openKanban,
      openTeamBoard,
      openQuotaBoard,
      openPokedexBoard,
      openNewTerminal: openPlainShellTerminal,
      openSettings: onShowSettings,
      openTaskFile,
      openTaskSession,
      launchTaskTerminal,
      syncSessionTabTitle,
    });
  }, [
    launchTaskTerminal,
    onShowSettings,
    openKanban,
    openPlainShellTerminal,
    openPokedexBoard,
    openQuotaBoard,
    openTaskFile,
    openTaskSession,
    openTeamBoard,
    registerWorkspaceActions,
    syncSessionTabTitle,
  ]);

  // VS Code-style Ctrl+` shortcut opens a fresh terminal tab globally.
  useEffect(() => {
    const handleNewTerminalShortcut = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (
        event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && (event.code === 'Backquote' || event.key === '`' || event.key === '~')
      ) {
        event.preventDefault();
        event.stopPropagation();
        openPlainShellTerminal();
      }
    };
    window.addEventListener('keydown', handleNewTerminalShortcut, true);
    return () => window.removeEventListener('keydown', handleNewTerminalShortcut, true);
  }, [openPlainShellTerminal]);

  const resolvedFileOpen = useFileOpenResolver(selectedProject, openFilePanel);

  const openFile = useCallback(
    (filePath: string) => {
      openFilePanel(filePath);
    },
    [openFilePanel],
  );

  const openFileInEditor = useCallback(
    (filePath: string, line?: number | null, fileProject?: Project, diffInfo?: CodeEditorDiffInfo | null) => {
      if (fileProject) openFilePanel(filePath, diffInfo ?? null, line ?? null, fileProject);
      else resolvedFileOpen(filePath, diffInfo ?? undefined, line);
    },
    [openFilePanel, resolvedFileOpen],
  );

  const openDirectory = useCallback((_directoryPath: string) => {
    // Directories are browsed directly inside the sidebar tree.
  }, []);

  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  const openSessionPanelRef = useRef(openSessionPanel);
  useEffect(() => {
    openSessionPanelRef.current = openSessionPanel;
  }, [openSessionPanel]);

  const selectedSessionId = selectedSession?.id ?? null;
  const selectedSessionProjectId = selectedSession?.__projectId ?? null;
  const selectedProjectId = selectedProject?.projectId ?? null;

  // Sync sidebar session selection into dockview panels (including re-clicks on an already selected session).
  useEffect(() => {
    const currentSession = selectedSessionRef.current;
    if (!selectedSessionId || !currentSession || !dockApiRef.current) return;
    const ownerProject = (selectedSessionProjectId
      ? projectsRef.current.find((candidate) => candidate.projectId === selectedSessionProjectId)
      : null) ?? selectedProjectRef.current;
    if (!ownerProject) return;
    if (selectedSessionProjectId && selectedSessionProjectId !== ownerProject.projectId) return;

    const key = `${sessionSelectTrigger}:${selectedSessionId}`;
    if (lastOpenedSessionKeyRef.current === key) return;
    lastOpenedSessionKeyRef.current = key;
    openSessionPanelRef.current(ownerProject, currentSession);
  }, [selectedProjectId, selectedSessionId, selectedSessionProjectId, sessionSelectTrigger]);

  // Sync sidebar "New Session" trigger into a fresh terminal tab.
  useEffect(() => {
    if (newSessionTrigger === lastNewSessionTriggerRef.current) return;
    lastNewSessionTriggerRef.current = newSessionTrigger;
    if (!selectedProject || !dockApiRef.current) return;
    lastOpenedSessionKeyRef.current = null;
    openNewTerminal({ direction: 'within' });
  }, [newSessionTrigger, openNewTerminal, selectedProject]);

  const dockActions = useMemo(
    () => ({ isMobile, openKanban, openTeamBoard, openQuotaBoard, openPokedexBoard, openGroupChat, openNewTerminal }),
    [isMobile, openGroupChat, openKanban, openNewTerminal, openPokedexBoard, openQuotaBoard, openTeamBoard],
  );

  const dockDisposablesRef = useRef<Array<{ dispose?: () => void }>>([]);
  const describeDockPanelRef = useRef(describeDockPanel);
  const syncSelectedTaskForPanelRef = useRef(syncSelectedTaskForPanel);
  const openNewTerminalRef = useRef(openNewTerminal);
  const openGroupChatRef = useRef(openGroupChat);
  const newSessionTriggerRef = useRef(newSessionTrigger);

  useEffect(() => {
    describeDockPanelRef.current = describeDockPanel;
  }, [describeDockPanel]);

  useEffect(() => {
    syncSelectedTaskForPanelRef.current = syncSelectedTaskForPanel;
  }, [syncSelectedTaskForPanel]);

  useEffect(() => {
    openNewTerminalRef.current = openNewTerminal;
  }, [openNewTerminal]);

  useEffect(() => {
    openGroupChatRef.current = openGroupChat;
  }, [openGroupChat]);

  useEffect(() => {
    newSessionTriggerRef.current = newSessionTrigger;
  }, [newSessionTrigger]);

  useEffect(
    () => () => {
      for (const disposable of dockDisposablesRef.current) {
        disposable?.dispose?.();
      }
      dockDisposablesRef.current = [];
      dockApiRef.current = null;
    },
    [],
  );

  const handleDockReady = useCallback(
    (event: DockviewReadyEvent) => {
      for (const disposable of dockDisposablesRef.current) {
        disposable?.dispose?.();
      }
      dockDisposablesRef.current = [];
      dockApiRef.current = event.api;

      const dRemove = event.api.onDidRemovePanel((panel) => {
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
        const removedLocalSessionId =
          panelParams?.kind === 'terminal' && !isRemoteNodeId(panelParams.nodeId)
            ? (panelParams.session?.id
              ?? (removedBound && !isRemoteNodeId(removedBound.nodeId) ? removedBound.sessionId : undefined))
            : undefined;
        if (removedLocalSessionId && selectedSessionRef.current?.id === removedLocalSessionId) {
          lastOpenedSessionKeyRef.current = null;
        }
        if ((event.api.panels?.length ?? 0) === 0) {
          notifyActiveDockPanel({ component: 'home', panelId: null, sessionId: null, nodeId: null });
        }
      });

      const dActive = event.api.onDidActivePanelChange((activeEvent) => {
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
        if (isRemoteNodeId(params.nodeId)) return;
        const bound = boundSessionsRef.current.get(panel.id);
        const activeSessionId = params.session?.id ?? bound?.sessionId;
        if (!activeSessionId) return;
        if (selectedSessionRef.current?.id === activeSessionId) return;

        const boundProvider = bound ? toSupportedProvider(bound.provider) : undefined;
        let resolvedProject = params.project;
        let resolvedSession: ProjectSession = params.session ?? {
          id: activeSessionId,
          ...(boundProvider ? { provider: boundProvider, __provider: boundProvider } : {}),
          __projectId: params.project.projectId,
        };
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
        lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${activeSessionId}`;
        onDockSessionFocusRef.current?.(resolvedProject, resolvedSession);
      });

      if (dRemove) dockDisposablesRef.current.push(dRemove);
      if (dActive) dockDisposablesRef.current.push(dActive);

      const project = selectedProjectRef.current;
      const currentSession = selectedSessionRef.current;
      const currentNewSessionTrigger = newSessionTriggerRef.current;
      let openedInitialPanel = false;
      if (project && currentSession && (!currentSession.__projectId || currentSession.__projectId === project.projectId)) {
        lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${currentSession.id}`;
        openSessionPanelRef.current(project, currentSession);
        openedInitialPanel = true;
      } else if (project && currentNewSessionTrigger > 0) {
        lastNewSessionTriggerRef.current = currentNewSessionTrigger;
        openNewTerminalRef.current({ direction: 'within' });
        openedInitialPanel = true;
      }

      if (pendingOpenGroupChatRef.current) {
        pendingOpenGroupChatRef.current = false;
        openGroupChatRef.current();
      } else if (!openedInitialPanel) {
        notifyActiveDockPanel('home');
      }
    },
    [],
  );

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject && !workbenchProjectId) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background">
      {isMobile && (
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-card px-2">
          <MobileMenuButton onMenuClick={onMenuClick} />
          <span className="truncate px-2 text-xs font-medium text-foreground">
            {selectedProject?.displayName ?? '任务工作台'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-xs text-foreground"
              onClick={openKanban}
            >
              看板
            </button>
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-xs text-foreground"
              onClick={() => openNewTerminal({ direction: 'within', isPlainShell: true })}
            >
              + 终端
            </button>
            <GroupChatToggleButton compact onOpen={openGroupChat} />
          </div>
        </div>
      )}

      <div className="workspace-dockview min-h-0 flex-1 overflow-hidden">
        <DockActionsProvider value={dockActions}>
          <DockviewReact
            theme={isDarkMode ? themeDracula : themeLight}
            components={DOCK_COMPONENTS}
            tabComponents={DOCK_TAB_COMPONENTS}
            rightHeaderActionsComponent={DockHeaderActions}
            watermarkComponent={DockWatermark}
            onReady={handleDockReady}
          />
        </DockActionsProvider>
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
