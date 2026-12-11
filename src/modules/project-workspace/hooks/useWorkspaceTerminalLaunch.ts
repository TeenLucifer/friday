import { useCallback, useEffect, useRef } from 'react';
import type { DockviewReadyEvent } from 'dockview-react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import type { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import type { TerminalDockParams } from '@/modules/project-workspace/WorkspaceDockPanels';
import {
  isAbsoluteFilePath,
  notifyActiveDockPanel,
  sessionPanelId,
} from '@/modules/project-workspace/utils/workspacePathUtils';
import {
  COORDINATOR_TASK_ID,
  isLocalNode,
  isRemoteNode,
  normalizePathKey,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type {
  CodeEditorDiffInfo,
  LLMProvider,
  Project,
  ProjectSession,
  SettingsMainTab,
  WorkbenchTaskSessionBinding,
} from '@/shared/types';
import { getSessionTitle, resolveSessionProvider } from '@/shared/utils';

type DockviewPanelManager = ReturnType<typeof useDockviewPanelManager>;

export type UseWorkspaceTerminalLaunchOptions = {
  manager: DockviewPanelManager;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  newSessionTrigger: number;
  sessionSelectTrigger: number;
  onShowSettings: (tab?: SettingsMainTab) => void;
};

/**
 * Orchestrates terminal & session panel launching across local/remote nodes,
 * workspace action registration, global `Ctrl+\`` shortcut, sidebar selection sync,
 * and command-palette file operations.
 */
export function useWorkspaceTerminalLaunch({
  manager,
  selectedProject,
  selectedSession,
  newSessionTrigger,
  sessionSelectTrigger,
  onShowSettings,
}: UseWorkspaceTerminalLaunchOptions) {
  const terminalSeqRef = useRef(0);

  const {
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
    openFilePanel,
    openTaskFile,
    syncSessionTabTitle,
    attachDockReady,
  } = manager;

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
      const normalizedNode = normalizePeerId(options?.nodeId ?? activeNodeIdRef.current, selfPeerIdRef.current);
      const project = options?.project
        ?? resolveWorkbenchProject(normalizedNode)
        ?? (canReadLocalProjectsCache(normalizedNode) ? selectedProjectRef.current : null);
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
      activeNodeIdRef,
      canReadLocalProjectsCache,
      dockApiRef,
      formatNodeTabTitle,
      handleOpenTerminalFile,
      handlePanelFocus,
      handleRegisterPanelKill,
      handleSessionBound,
      lastNewSessionTriggerRef,
      panelTaskMetaRef,
      resolveWorkbenchProject,
      selectedProjectRef,
      selfPeerIdRef,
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
      const normalizedNode = normalizePeerId(nodeId, selfPeerIdRef.current);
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
          && normalizePeerId(panelParams.nodeId, selfPeerIdRef.current) === normalizedNode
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
      boundSessionsRef,
      dockApiRef,
      formatNodeTabTitle,
      handleOpenTerminalFile,
      handlePanelFocus,
      handleRegisterPanelKill,
      handleSessionBound,
      readNodeContext,
      selfPeerIdRef,
      setFocusedTask,
      setSelectedTaskId,
      syncSelectedTaskForPanel,
    ],
  );

  const openTaskSession = useCallback(
    (binding: WorkbenchTaskSessionBinding, preferredRepo?: string, taskId?: string, nodeId?: string) => {
      const isFridayTask = taskId === COORDINATOR_TASK_ID;
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(nodeId ?? activeNodeIdRef.current, selfId);
      const fridayProject = isFridayTask ? resolveFridayProject(normalizedNode) : null;
      const trimmedPreferredRepo = preferredRepo?.trim();
      const preferredRepoProject =
        !fridayProject && trimmedPreferredRepo
          ? resolveProjectForRepo(trimmedPreferredRepo, normalizedNode)
          : null;
      const isVerifiedPreferredRepo = Boolean(
        trimmedPreferredRepo
        && (
          isAbsoluteFilePath(trimmedPreferredRepo.replace(/\\/g, '/'))
          || readNodeContext(normalizedNode).availableRepos.some(
            (repo) => repo.name.toLowerCase() === trimmedPreferredRepo.toLowerCase(),
          )
        ),
      );
      const canUseLocalProjectsRef = canReadLocalProjectsCache(normalizedNode);

      if (canUseLocalProjectsRef) {
        for (const project of projectsRef.current) {
          const matched = (project.sessions ?? []).find((session) => {
            const sessionProvider = resolveSessionProvider(session);
            return session.id === binding.id && (!sessionProvider || sessionProvider === binding.provider);
          });
          if (matched) {
            const targetProject =
              fridayProject ?? (isVerifiedPreferredRepo ? preferredRepoProject : null) ?? project;
            const resolvedProvider = resolveSessionProvider(matched, binding.provider) ?? binding.provider;
            const customLabel = binding.label?.trim();
            const normalizedMatched: ProjectSession = {
              ...matched,
              ...(targetProject.projectId ? { __projectId: targetProject.projectId } : {}),
              ...(customLabel ? { summary: customLabel, name: customLabel } : {}),
              provider: resolvedProvider,
              __provider: resolvedProvider,
            };
            lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${normalizedMatched.id}`;
            openSessionPanel(targetProject, normalizedMatched, normalizedNode, taskId);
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
        if (isLocalNode(normalizedNode, selfId)) {
          lastOpenedSessionKeyRef.current = `${sessionSelectTriggerRef.current}:${fallbackSession.id}`;
        }
        openSessionPanel(owner, fallbackSession, normalizedNode, taskId);
        if (isLocalNode(normalizedNode, selfId)) {
          onDockSessionFocusRef.current?.(owner, fallbackSession);
        }
      };

      const owner = fridayProject ?? preferredRepoProject ?? resolveProjectForRepo(preferredRepo, normalizedNode);
      if (owner) {
        openWithOwner(owner);
        return;
      }

      if (!isRemoteNode(normalizedNode, selfId)) return;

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
          if (isFridayTask) {
            const baseRoot = (remoteOwner.fullPath || remoteOwner.path || '').replace(/[\\/]+$/, '');
            const fridayPath = baseRoot
              ? `${baseRoot}/tasks/_friday`
              : (remoteOwner.fullPath || remoteOwner.path || 'tasks/_friday');
            openWithOwner({
              ...remoteOwner,
              path: fridayPath,
              fullPath: fridayPath,
              displayName: '星期五',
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
    [
      activeNodeIdRef,
      canReadLocalProjectsCache,
      ensureRemoteWorkbenchProject,
      lastOpenedSessionKeyRef,
      onDockSessionFocusRef,
      openSessionPanel,
      projectsRef,
      readNodeContext,
      resolveFridayProject,
      resolveProjectForRepo,
      selfPeerIdRef,
      sessionSelectTriggerRef,
    ],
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
      const selfId = selfPeerIdRef.current;
      const normalizedNode = normalizePeerId(options.nodeId ?? activeNodeIdRef.current, selfId);
      const explicitCwd = options.cwd?.trim();
      let targetProject: Project | null = null;

      if (explicitCwd) {
        const canUseLocalProjectsRef = canReadLocalProjectsCache(normalizedNode);
        const matchedLocal = canUseLocalProjectsRef
          ? projectsRef.current.find(
              (item) => normalizePathKey(item.fullPath || item.path || '') === normalizePathKey(explicitCwd),
            )
          : undefined;
        const baseProject = matchedLocal
          ?? resolveWorkbenchProject(normalizedNode)
          ?? (canUseLocalProjectsRef ? selectedProjectRef.current : null);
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
          : options.taskId === COORDINATOR_TASK_ID
            ? resolveFridayProject(normalizedNode)
            : (resolveTaskDirProject(options.taskId, normalizedNode) ?? resolveProjectForRepo(undefined, normalizedNode));
      }

      if (!targetProject) {
        if (options.taskId === COORDINATOR_TASK_ID && isRemoteNode(normalizedNode, selfId)) {
          void ensureRemoteWorkbenchProject(normalizedNode).then((remoteOwner) => {
            if (!remoteOwner) return;
            const baseRoot = (remoteOwner.fullPath || remoteOwner.path || '').replace(/[\\/]+$/, '');
            const fridayPath = baseRoot
              ? `${baseRoot}/tasks/_friday`
              : (remoteOwner.fullPath || remoteOwner.path || 'tasks/_friday');
            openNewTerminal({
              project: {
                ...remoteOwner,
                path: fridayPath,
                fullPath: fridayPath,
                displayName: '星期五',
              },
              initialProvider: options.provider,
              isPlainShell: options.isPlainShell,
              taskId: options.taskId,
              nodeId: normalizedNode,
              ...(options.agentId ? { agentId: options.agentId } : {}),
              ...(options.label ? { label: options.label } : {}),
            });
          });
        }
        return;
      }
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
    [
      activeNodeIdRef,
      canReadLocalProjectsCache,
      ensureRemoteWorkbenchProject,
      openNewTerminal,
      projectsRef,
      resolveFridayProject,
      resolveProjectForRepo,
      resolveTaskDirProject,
      resolveWorkbenchProject,
      selectedProjectRef,
      selfPeerIdRef,
    ],
  );

  const openPlainShellTerminal = useCallback(() => {
    openNewTerminal({ direction: 'within', isPlainShell: true });
  }, [openNewTerminal]);

  useEffect(() => {
    return registerWorkspaceActions({
      openKanban,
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
  const openNewTerminalRef = useRef(openNewTerminal);

  useEffect(() => {
    openSessionPanelRef.current = openSessionPanel;
  }, [openSessionPanel]);

  useEffect(() => {
    openNewTerminalRef.current = openNewTerminal;
  }, [openNewTerminal]);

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
  }, [
    dockApiRef,
    lastOpenedSessionKeyRef,
    projectsRef,
    selectedProjectId,
    selectedProjectRef,
    selectedSessionId,
    selectedSessionProjectId,
    selectedSessionRef,
    sessionSelectTrigger,
  ]);

  // Sync sidebar "New Session" trigger into a fresh terminal tab.
  useEffect(() => {
    if (newSessionTrigger === lastNewSessionTriggerRef.current) return;
    lastNewSessionTriggerRef.current = newSessionTrigger;
    if (!selectedProject || !dockApiRef.current) return;
    lastOpenedSessionKeyRef.current = null;
    openNewTerminal({ direction: 'within' });
  }, [dockApiRef, lastNewSessionTriggerRef, lastOpenedSessionKeyRef, newSessionTrigger, openNewTerminal, selectedProject]);

  const handleDockReady = useCallback(
    (event: DockviewReadyEvent) => {
      attachDockReady(event, {
        openSessionPanel: (...args) => openSessionPanelRef.current(...args),
        openNewTerminal: (...args) => openNewTerminalRef.current(...args),
      });
    },
    [attachDockReady],
  );

  return {
    openNewTerminal,
    handleDockReady,
  };
}
