import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';

import {
  AgentActionConfirmModal,
  buildAgentContextMenuItems,
  type AgentPendingConfirmAction,
} from '@/modules/agents/agentContextMenu';
import AgentCreateModal from '@/modules/agents/AgentCreateModal';
import AgentDetailDrawer from '@/modules/agents/AgentDetailDrawer';
import AgentEditModal from '@/modules/agents/AgentEditModal';
import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import {
  AGENT_ROLE_PRESETS,
  joinAgentPath,
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  toAgentProvider,
  type AgentRecord,
  type PokemonEvolutionEdge,
} from '@/modules/agents/types';
import type { AgentDocumentFilename } from '@/modules/agents/utils/agentTemplatesApi';
import { PokemonAvatar, useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks } from '@/modules/tasks';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  formatPlatformBadge,
  formatPlatformDisplayName,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import { AppContextMenu, PixelDinoMark, PixelPlusIcon, useContextMenu } from '@/shared/ui';

export type SidebarAgentsPanelProps = {
  searchFilter?: string;
  /** Incrementing nonce triggered by the desktop drawer header "+ 新建人员" button. */
  createAgentRequestNonce?: number;
  /** When embedded inside the unified Workbench sidebar, drop the h-full independent scroll wrapper so the parent scrolls naturally. */
  embedded?: boolean;
};

const CANONICAL_ROLE_ORDER = ['总控', '工程全栈', '算法全栈', '项目验收'] as const;
const CANONICAL_ROLE_RANK = new Map<string, number>(
  CANONICAL_ROLE_ORDER.map((role, index) => [role, index]),
);
const PRESET_ROLE_RANK = new Map<string, number>(
  AGENT_ROLE_PRESETS.map((role, index) => [role, index]),
);

function inferRepoNameFromCwd(cwd: string, availableRepoNames: Set<string>): string | undefined {
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const leaf = normalized.split('/').pop() || '';
  if (availableRepoNames.has(leaf)) return leaf;
  return undefined;
}

export const SIDEBAR_AGENT_NODE_EXPANDED_STORAGE_KEY = 'friday.v3.sidebar.agentNodeExpanded';

function readPersistedNodeExpandedMap(): Record<string, boolean> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SIDEBAR_AGENT_NODE_EXPANDED_STORAGE_KEY);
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

function writePersistedNodeExpandedMap(next: Record<string, boolean>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SIDEBAR_AGENT_NODE_EXPANDED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota, private-mode, or test environment errors.
  }
}

type DepartmentGroup = {
  nodeId: string;
  label: string;
  isRemote: boolean;
  isOffline: boolean;
  totalCount: number;
  roleGroups: Array<[string, AgentRecord[]]>;
  archivedAgents: AgentRecord[];
};

/** Drawer panel for the FRIDAY 2.0 "团队" Activity Rail tab: machine-department first, then fixed role groups with compact single-line agent rows. */
function SidebarAgentsPanel({
  searchFilter = '',
  createAgentRequestNonce = 0,
  embedded = false,
}: SidebarAgentsPanelProps) {
  const agentsCtx = useAgentsOptional();
  const groupChat = useGroupChatOptional();
  const busySessionIds = useBusySessionIdSetOptional();
  const { nodes, activeNodeId, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const isNodeOffline = useCallback(
    (targetId?: string | null): boolean => {
      if (typeof contextIsNodeOffline === 'function') return contextIsNodeOffline(targetId);
      const norm = normalizePeerId(targetId, selfPeerId);
      const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === norm);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    [contextIsNodeOffline, nodes, selfPeerId],
  );
  const { availableRepos, getNodeSnapshot, openRepoDrawer, setFocusedTask, workspaceActions } = useTasks();

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [detailAgentKey, setDetailAgentKey] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [evolvingTarget, setEvolvingTarget] = useState<{
    agent: AgentRecord;
    evolutions: PokemonEvolutionEdge[];
  } | null>(null);
  const [nodeExpandedMap, setNodeExpandedMap] = useState<Record<string, boolean>>(
    readPersistedNodeExpandedMap,
  );
  const [archivedExpandedByNode, setArchivedExpandedByNode] = useState<Record<string, boolean>>({});
  const [restoringAgentId, setRestoringAgentId] = useState<string | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<AgentPendingConfirmAction | null>(null);
  const contextMenu = useContextMenu<AgentRecord>();

  const prevCreateNonceRef = useRef(createAgentRequestNonce);

  useEffect(() => {
    if (createAgentRequestNonce > prevCreateNonceRef.current) {
      setCreateModalOpen(true);
    }
    prevCreateNonceRef.current = createAgentRequestNonce;
  }, [createAgentRequestNonce]);

  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [normalizePeerId(node.id, selfPeerId), node])),
    [nodes, selfPeerId],
  );

  const templateSortOrderByRole = useMemo(() => {
    const map = new Map<string, number>();
    (agentsCtx?.roleTemplates ?? []).forEach((tpl, index) => {
      const trimmed = tpl.roleName.trim();
      if (trimmed && !map.has(trimmed)) {
        map.set(trimmed, Number.isFinite(tpl.sortOrder) ? tpl.sortOrder : index);
      }
    });
    return map;
  }, [agentsCtx?.roleTemplates]);

  const normalizedQuery = searchFilter.trim().toLowerCase();

  const matchesQuery = (agent: AgentRecord): boolean => {
    if (!normalizedQuery) return true;
    const nodeInfo = nodesById.get(normalizePeerId(agent.nodeId, selfPeerId));
    const fields: Array<string | null | undefined> = [
      agent.name,
      agent.role,
      agent.nodeName,
      nodeInfo?.displayName,
      resolveAgentPokemonSpec(agent).name,
    ];
    for (const proj of agent.projects ?? []) {
      fields.push(proj.projectTitle, proj.projectId);
    }
    return matchesAnyFuzzyField(fields, searchFilter);
  };

  const allExistingRoles = useMemo(() => {
    const roles = new Set<string>();
    for (const tpl of agentsCtx?.roleTemplates ?? []) {
      const trimmed = tpl.roleName.trim();
      if (trimmed) roles.add(trimmed);
    }
    for (const agent of agentsCtx?.agents ?? []) {
      const trimmed = agent.role.trim();
      if (trimmed) roles.add(trimmed);
    }
    return Array.from(roles);
  }, [agentsCtx?.agents, agentsCtx?.roleTemplates]);

  const departmentGroups = useMemo<DepartmentGroup[]>(() => {
    const activeAgents = (agentsCtx?.agents ?? []).filter(
      (agent) => agent.status !== 'archived' && matchesQuery(agent),
    );
    const archivedMatching = (agentsCtx?.agents ?? []).filter(
      (agent) => agent.status === 'archived' && matchesQuery(agent),
    );

    const byNode = new Map<string, AgentRecord[]>();
    const archivedByNode = new Map<string, AgentRecord[]>();
    // Initialize every paired node (including offline peers) as a department when not filtering by search,
    // so 0-member nodes and offline mirrors stay visible and readable.
    if (!normalizedQuery) {
      for (const node of nodes) {
        const nid = normalizePeerId(node.id, selfPeerId);
        if (!byNode.has(nid)) {
          byNode.set(nid, []);
        }
      }
    }
    for (const agent of activeAgents) {
      const nid = normalizePeerId(agent.nodeId, selfPeerId);
      const bucket = byNode.get(nid) ?? [];
      bucket.push(agent);
      byNode.set(nid, bucket);
    }
    for (const agent of archivedMatching) {
      const nid = normalizePeerId(agent.nodeId, selfPeerId);
      if (!byNode.has(nid)) {
        byNode.set(nid, []);
      }
      const bucket = archivedByNode.get(nid) ?? [];
      bucket.push(agent);
      archivedByNode.set(nid, bucket);
    }

    const compareRoles = (roleA: string, roleB: string): number => {
      const canonA = CANONICAL_ROLE_RANK.get(roleA);
      const canonB = CANONICAL_ROLE_RANK.get(roleB);
      if (canonA !== undefined && canonB !== undefined && canonA !== canonB) {
        return canonA - canonB;
      }
      if (canonA !== undefined && canonB === undefined) return -1;
      if (canonA === undefined && canonB !== undefined) return 1;

      const tplA = templateSortOrderByRole.get(roleA);
      const tplB = templateSortOrderByRole.get(roleB);
      if (tplA !== undefined && tplB !== undefined && tplA !== tplB) {
        return tplA - tplB;
      }
      if (tplA !== undefined && tplB === undefined) return -1;
      if (tplA === undefined && tplB !== undefined) return 1;

      const presetA = PRESET_ROLE_RANK.get(roleA) ?? 999;
      const presetB = PRESET_ROLE_RANK.get(roleB) ?? 999;
      if (presetA !== presetB) return presetA - presetB;
      return roleA.localeCompare(roleB, 'zh-CN');
    };

    const statusRank = (item: AgentRecord) => {
      const st = resolveAgentLiveStatus(item, busySessionIds);
      if (st === 'busy') return 0;
      if (st === 'idle') return 1;
      return 2;
    };

    const departments: DepartmentGroup[] = Array.from(byNode.entries()).map(([nodeId, nodeAgents]) => {
      const isRemote = isRemoteNode(nodeId, selfPeerId);
      const isOffline = isNodeOffline(nodeId);
      const nodeInfo = nodesById.get(nodeId);
      const localPlatformName = formatPlatformDisplayName(nodeInfo?.platform, false);
      const localFallbackLabel = localPlatformName === 'Local' ? '本机部门' : `本机部门 · ${localPlatformName}`;
      const nodeArchived = (archivedByNode.get(nodeId) ?? []).sort((a, b) =>
        a.name.localeCompare(b.name, 'zh-CN'),
      );
      const label =
        nodeInfo?.displayName?.trim()
        || nodeAgents.find((a) => a.nodeName?.trim())?.nodeName?.trim()
        || nodeArchived.find((a) => a.nodeName?.trim())?.nodeName?.trim()
        || (isRemote ? nodeId : localFallbackLabel);

      const roleMap = new Map<string, AgentRecord[]>();
      for (const agent of nodeAgents) {
        const roleKey = agent.role.trim() || '其他';
        const bucket = roleMap.get(roleKey) ?? [];
        bucket.push(agent);
        roleMap.set(roleKey, bucket);
      }

      const roleGroups = Array.from(roleMap.entries()).sort(([roleA], [roleB]) =>
        compareRoles(roleA, roleB),
      );

      for (const [, list] of roleGroups) {
        list.sort((a, b) => {
          const diff = statusRank(a) - statusRank(b);
          if (diff !== 0) return diff;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
      }

      return {
        nodeId,
        label,
        isRemote,
        isOffline,
        totalCount: nodeAgents.length,
        roleGroups,
        archivedAgents: nodeArchived,
      };
    });

    departments.sort((a, b) => {
      const aLocal = isLocalNode(a.nodeId, selfPeerId);
      const bLocal = isLocalNode(b.nodeId, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      if (a.isOffline !== b.isOffline) return a.isOffline ? 1 : -1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });

    return departments;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsCtx?.agents, busySessionIds, isNodeOffline, nodes, nodesById, normalizedQuery, selfPeerId, templateSortOrderByRole]);

  const toggleDeptArchivedCollapse = (nodeId: string) => {
    setArchivedExpandedByNode((prev) => ({
      ...prev,
      [nodeId]: !prev[nodeId],
    }));
  };

  const toggleDeptCollapse = (nodeId: string) => {
    setNodeExpandedMap((prev) => {
      const currentExpanded = prev[nodeId] !== false;
      const next = {
        ...prev,
        [nodeId]: !currentExpanded,
      };
      writePersistedNodeExpandedMap(next);
      return next;
    });
  };

  const handleOpenAgentTerminal = (agent: AgentRecord) => {
    const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
    if (isNodeOffline(normalizedNode)) return;
    const activeProject = (agent.projects ?? []).find((proj) => proj.projectStatus !== 'archived')
      ?? agent.projects?.[0];
    const targetCwd = agent.launchCwd || agent.workspaceDir;
    const nodeRepos = getNodeSnapshot?.(normalizedNode)?.availableRepos
      ?? (normalizedNode === normalizePeerId(activeNodeId, selfPeerId) ? availableRepos : []);
    const inferredRepo = inferRepoNameFromCwd(targetCwd, new Set(nodeRepos.map((repo) => repo.name)));
    const provider = toAgentProvider(agent.provider);
    const taskId = agent.id === '_friday' || agent.role === '总控'
      ? '_friday'
      : (activeProject?.projectId ?? agent.id);

    if (agent.sessionId) {
      workspaceActions.openTaskSession(
        {
          provider,
          id: agent.sessionId,
          label: agent.name,
        },
        inferredRepo,
        taskId,
        normalizedNode,
      );
      return;
    }

    workspaceActions.launchTaskTerminal({
      taskId,
      ...(inferredRepo ? { repoName: inferredRepo } : {}),
      provider,
      nodeId: normalizedNode,
      agentId: agent.id,
      cwd: agent.workspaceDir || agent.launchCwd,
      label: agent.name,
    });
  };

  const handleOpenAgentDm = (agent: AgentRecord) => {
    if (!groupChat) return;
    const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
    const activeProject = (agent.projects ?? []).find((proj) => proj.projectStatus !== 'archived')
      ?? agent.projects?.[0];
    const toTaskId = agent.id === '_friday' || agent.role === '总控'
      ? '_friday'
      : (activeProject?.projectId ?? agent.id);
    void groupChat.startDmChannel({
      toTaskId,
      toNodeId: normalizedNode,
      toAgentId: agent.id,
      ...(agent.sessionId ? { toSessionId: agent.sessionId } : {}),
    });
  };

  const getAgentKey = (agent: AgentRecord): string => `${normalizePeerId(agent.nodeId, selfPeerId)}:${agent.id}`;

  const selectedDetailAgent = useMemo(() => {
    if (!detailAgentKey) return null;
    return (agentsCtx?.agents ?? []).find((agent) => getAgentKey(agent) === detailAgentKey) ?? null;
  }, [agentsCtx?.agents, detailAgentKey]);

  const handleOpenAgentFile = (agent: AgentRecord, filename: AgentDocumentFilename) => {
    const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
    if (isNodeOffline(normalizedNode)) return;
    const baseDir = agent.workspaceDir || agent.launchCwd;
    if (!baseDir) return;
    const filePath = joinAgentPath(baseDir, filename);
    workspaceActions.openTaskFile(filePath, normalizedNode);
  };

  const handleSelectProject = (projectId: string, projectNodeId: string) => {
    setFocusedTask(projectId, normalizePeerId(projectNodeId, selfPeerId));
    workspaceActions.openKanban();
  };

  const handleOpenAgentWorkspace = (agent: AgentRecord) => {
    const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
    if (isNodeOffline(normalizedNode)) return;
    const dirPath = agent.workspaceDir || agent.launchCwd;
    if (!dirPath) return;
    openRepoDrawer({
      name: `${agent.name} 工作空间`,
      path: dirPath,
      ...(isRemoteNode(normalizedNode, selfPeerId) ? { nodeId: normalizedNode } : {}),
    });
  };

  const handleRestoreArchivedAgent = async (agent: AgentRecord) => {
    if (!agentsCtx || restoringAgentId) return;
    setRestoringAgentId(agent.id);
    try {
      await agentsCtx.updateAgent(agent.id, { status: 'active' }, agent.nodeId);
      await agentsCtx.refreshAgents();
    } finally {
      setRestoringAgentId(null);
    }
  };

  const handleConfirmContextAction = async (action: AgentPendingConfirmAction) => {
    if (!agentsCtx) return;
    const { kind, agent } = action;
    if (kind === 'reset-session') {
      await agentsCtx.resetAgentSession(agent.id, agent.nodeId);
      return;
    }
    if (kind === 'archive') {
      await agentsCtx.updateAgent(agent.id, { status: 'archived' }, agent.nodeId);
      return;
    }
    if (agent.status !== 'archived') {
      await agentsCtx.updateAgent(agent.id, { status: 'archived' }, agent.nodeId);
    }
    await agentsCtx.deleteAgent(agent.id, agent.nodeId);
    if (detailAgentKey === getAgentKey(agent)) {
      setDetailAgentKey(null);
    }
  };

  const contextMenuItems = useMemo(() => {
    if (!contextMenu.state) return [];
    const targetAgent = contextMenu.state.data;
    const targetNodeId = normalizePeerId(targetAgent.nodeId, selfPeerId);
    const targetOffline = isNodeOffline(targetNodeId);
    return buildAgentContextMenuItems(targetAgent, {
      isNodeOffline: targetOffline,
      canStartDm: Boolean(groupChat),
      canResetSession: typeof agentsCtx?.resetAgentSession === 'function',
      onOpenTerminal: handleOpenAgentTerminal,
      onStartDm: groupChat ? handleOpenAgentDm : undefined,
      onViewAgent: (agent) => {
        setEditingAgent(null);
        setDetailAgentKey(getAgentKey(agent));
      },
      onEditAgent: (agent) => {
        setDetailAgentKey(null);
        setEditingAgent(agent);
      },
      onOpenWorkspace: handleOpenAgentWorkspace,
      onRequestResetSession: (agent) => setPendingConfirmAction({ kind: 'reset-session', agent }),
      onRequestArchive: (agent) => setPendingConfirmAction({ kind: 'archive', agent }),
      onRestoreAgent: handleRestoreArchivedAgent,
      onRequestDelete: (agent) => setPendingConfirmAction({ kind: 'delete', agent }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsCtx, contextMenu.state, groupChat, isNodeOffline, selfPeerId]);

  const isLoading = agentsCtx?.isLoading ?? false;

  return (
    <div
      data-testid="sidebar-agents-panel"
      data-embedded={embedded ? 'true' : 'false'}
      className={embedded ? 'flex flex-col' : 'flex h-full min-h-0 flex-col'}
    >
      <div className={embedded ? 'px-2 pb-3 pt-1' : 'min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-2'}>
        {isLoading && departmentGroups.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">正在加载团队成员…</p>
        ) : departmentGroups.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
            <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
            <p className="text-xs text-muted-foreground">
              {normalizedQuery ? '没有匹配的团队人员' : '还没有团队人员，新建一位开始协作'}
            </p>
            {!normalizedQuery && (
              <button
                type="button"
                data-testid="agents-empty-create-button"
                onClick={() => setCreateModalOpen(true)}
                className="friday-pixel-btn mt-1 inline-flex h-7 items-center gap-1 bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建人员</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {departmentGroups.map((dept) => {
              const isExpanded = normalizedQuery.length > 0 || nodeExpandedMap[dept.nodeId] !== false;
              return (
                <section
                  key={dept.nodeId}
                  data-testid={`agents-dept-${dept.nodeId}`}
                  className="space-y-2"
                >
                  <button
                    type="button"
                    data-testid={`agents-dept-toggle-${dept.nodeId}`}
                    aria-expanded={isExpanded}
                    onClick={() => toggleDeptCollapse(dept.nodeId)}
                    className="flex w-full items-center justify-between gap-1.5 rounded-md bg-muted/45 px-1.5 py-1 text-left transition-colors hover:bg-accent/60"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className={`font-pixel shrink-0 rounded-[2px] border px-1 py-0.5 text-[8px] leading-none ${
                          dept.isOffline
                            ? 'border-border/70 bg-muted/70 text-muted-foreground'
                            : dept.isRemote
                              ? 'border-amber-500/45 bg-amber-500/12 text-amber-600 dark:text-amber-300'
                              : 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                        }`}
                      >
                        {formatPlatformBadge(
                          nodes.find((n) => normalizePeerId(n.id, selfPeerId) === dept.nodeId)?.platform,
                          dept.isRemote,
                        )}
                      </span>
                      <span
                        className={`truncate text-[11px] font-semibold ${
                          dept.isOffline ? 'text-muted-foreground' : 'text-foreground/90'
                        }`}
                      >
                        {dept.label}
                      </span>
                      {dept.isOffline && (
                        <span
                          data-testid={`agents-dept-offline-${dept.nodeId}`}
                          className="shrink-0 rounded-[2px] border border-border/75 bg-muted/75 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                        >
                          离线
                        </span>
                      )}
                    </div>
                    <span className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/75">
                      {dept.totalCount}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="space-y-2.5 pl-1">
                      {dept.roleGroups.length === 0 && dept.archivedAgents.length === 0 ? (
                        <p
                          data-testid={`agents-dept-empty-${dept.nodeId}`}
                          className="px-2 py-1.5 text-[11px] text-muted-foreground/70"
                        >
                          暂无成员
                        </p>
                      ) : (
                        dept.roleGroups.map(([roleName, roleAgents]) => (
                        <div
                          key={`${dept.nodeId}:${roleName}`}
                          data-testid={`agents-role-group-${dept.nodeId}-${roleName}`}
                          data-role-name={roleName}
                        >
                          <div className="mb-1 flex items-center justify-between gap-1 px-1.5">
                            <span className="truncate text-[11px] font-medium text-muted-foreground/85">
                              {roleName}
                            </span>
                            <span className="font-pixel text-[9px] text-muted-foreground/60">
                              {roleAgents.length}
                            </span>
                          </div>

                          <div className="space-y-0.5">
                            {roleAgents.map((agent) => {
                              const spec = resolveAgentPokemonSpec(agent);
                              const liveStatus = dept.isOffline
                                ? 'offline'
                                : resolveAgentLiveStatus(agent, busySessionIds);
                              const progression = resolveAgentProgression(agent);
                              const canEvolve = !dept.isOffline && progression.availableEvolutions.length > 0;
                              const activeProjects = (agent.projects ?? []).filter(
                                (proj) => proj.projectStatus !== 'archived',
                              );
                              const isCoordinator = agent.id === '_friday' || agent.role === '总控';
                              const isIdleUnassigned =
                                !dept.isOffline
                                && agent.status !== 'archived'
                                && !isCoordinator
                                && activeProjects.length === 0;
                              const activeProjectsSummary = activeProjects.length > 0
                                ? ` · 项目：${activeProjects.map((proj) => `${proj.projectTitle}${proj.memberRole === 'pm' ? ' (PM)' : ''}`).join('、')}`
                                : '';
                              const agentPath = (agent.launchCwd || agent.workspaceDir || '').trim();

                              return (
                                <div
                                  key={`${normalizePeerId(agent.nodeId, selfPeerId)}:${agent.id}`}
                                  data-testid={`agent-row-${agent.id}`}
                                  data-agent-status={liveStatus}
                                  data-node-offline={dept.isOffline ? 'true' : 'false'}
                                  onContextMenu={(event) => contextMenu.open(event, agent)}
                                  className={`group relative flex items-center gap-1.5 rounded-lg px-2 py-1 transition-colors hover:bg-accent/60 ${
                                    dept.isOffline ? 'opacity-70' : ''
                                  }`}
                                >
                                  <button
                                    type="button"
                                    data-testid={`agent-row-open-${agent.id}`}
                                    title={
                                      dept.isOffline
                                        ? `查看「${agent.name}」档案（离线只读）`
                                        : `查看「${agent.name}」详情${agentPath ? ` (${agentPath})` : ''}${activeProjectsSummary}`
                                    }
                                    onClick={() => setDetailAgentKey(getAgentKey(agent))}
                                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                  >
                                    <span className={dept.isOffline ? 'shrink-0 grayscale' : 'shrink-0'}>
                                      <PokemonAvatar
                                        spec={spec}
                                        label={agent.name}
                                        size="sm"
                                        status={liveStatus}
                                      />
                                    </span>
                                    <div className="min-w-0 flex-1 space-y-0.5">
                                      <div className="flex min-w-0 items-center gap-1">
                                        <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                                          {agent.name}
                                        </span>
                                        <span
                                          data-testid={`sidebar-agent-level-${agent.id}`}
                                          data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                                          className={`font-pixel shrink-0 rounded-[2px] border px-1 py-0.5 text-[7px] leading-none tabular-nums ${
                                            progression.isMaxLevel
                                              ? 'border-amber-400/75 bg-amber-400/20 text-amber-600 dark:text-amber-300'
                                              : 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                                          }`}
                                        >
                                          Lv.{progression.level}
                                        </span>
                                      </div>
                                      <div
                                        role="progressbar"
                                        aria-label={`${agent.name} 经验进度`}
                                        aria-valuemin={0}
                                        aria-valuemax={100}
                                        aria-valuenow={progression.levelProgressPct}
                                        data-testid={`sidebar-agent-exp-bar-${agent.id}`}
                                        className="h-[2px] w-full max-w-[96px] overflow-hidden rounded-full bg-muted/80"
                                      >
                                        <div
                                          className={`h-full transition-all duration-300 ${
                                            progression.isMaxLevel
                                              ? 'bg-gradient-to-r from-amber-400 to-yellow-300'
                                              : 'bg-sky-500'
                                          }`}
                                          style={{ width: `${progression.levelProgressPct}%` }}
                                        />
                                      </div>
                                    </div>
                                  </button>

                                  {dept.isOffline && (
                                    <span
                                      data-testid={`sidebar-agent-offline-badge-${agent.id}`}
                                      title="所属节点当前离线，仅支持只读查看"
                                      className="shrink-0 rounded-[2px] border border-border/70 bg-muted/60 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                                    >
                                      离线只读
                                    </span>
                                  )}

                                  {isIdleUnassigned && (
                                    <span
                                      data-testid={`sidebar-agent-idle-badge-${agent.id}`}
                                      title="当前未绑定活跃项目"
                                      className="shrink-0 rounded-[2px] border border-border/70 bg-muted/60 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground/85"
                                    >
                                      空闲
                                    </span>
                                  )}

                                  {canEvolve && (
                                    <button
                                      type="button"
                                      data-testid={`sidebar-agent-evolve-${agent.id}`}
                                      title="已达到进化条件，点击触发进化演出"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        setEvolvingTarget({
                                          agent,
                                          evolutions: progression.availableEvolutions,
                                        });
                                      }}
                                      className="animate-pulse shrink-0 rounded-none border border-amber-400/80 bg-amber-400/20 px-1 py-0.5 text-[9px] font-semibold leading-none text-amber-700 transition-colors hover:bg-amber-400/35 dark:text-amber-200"
                                    >
                                      进化
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                        ))
                      )}

                      {dept.archivedAgents.length > 0 && (() => {
                        const isDeptArchivedOpen =
                          Boolean(archivedExpandedByNode[dept.nodeId])
                          || normalizedQuery.length > 0;
                        return (
                          <div
                            data-testid={`agents-node-archived-section-${dept.nodeId}`}
                            className="mt-1 border-t border-border/40 pt-1"
                          >
                            <button
                              type="button"
                              data-testid={`agents-node-archived-toggle-${dept.nodeId}`}
                              aria-expanded={isDeptArchivedOpen}
                              onClick={() => toggleDeptArchivedCollapse(dept.nodeId)}
                              className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                            >
                              {isDeptArchivedOpen ? (
                                <ChevronDown className="h-3 w-3 shrink-0" />
                              ) : (
                                <ChevronRight className="h-3 w-3 shrink-0" />
                              )}
                              <span className="truncate">已归档 ({dept.archivedAgents.length})</span>
                            </button>

                            {isDeptArchivedOpen && (
                              <div className="mt-0.5 space-y-0.5">
                                {dept.archivedAgents.map((agent) => {
                                  const spec = resolveAgentPokemonSpec(agent);
                                  const normalizedAgentNodeId = normalizePeerId(agent.nodeId, selfPeerId);
                                  const isOffline = dept.isOffline || isNodeOffline(normalizedAgentNodeId);
                                  return (
                                    <div
                                      key={`${normalizedAgentNodeId}:${agent.id}`}
                                      data-testid={`agent-archived-row-${agent.id}`}
                                      onContextMenu={(event) => contextMenu.open(event, agent)}
                                      className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-accent/50"
                                    >
                                      <div className="flex min-w-0 items-center gap-2">
                                        <PokemonAvatar
                                          spec={spec}
                                          label={agent.name}
                                          size="sm"
                                          status="offline"
                                        />
                                        <div className="min-w-0">
                                          <div className="flex items-center gap-1">
                                            <span className="truncate text-xs font-medium text-foreground/75">
                                              {agent.name}
                                            </span>
                                            {isOffline && (
                                              <span className="shrink-0 rounded-[2px] border border-border/65 bg-muted/65 px-1 text-[9px] text-muted-foreground">
                                                离线只读
                                              </span>
                                            )}
                                          </div>
                                          <div className="truncate text-[10px] text-muted-foreground/75">
                                            {agent.role}
                                          </div>
                                        </div>
                                      </div>

                                      <button
                                        type="button"
                                        data-testid={`agent-restore-${agent.id}`}
                                        aria-label={`恢复「${agent.name}」`}
                                        title={isOffline ? '所属节点离线，无法恢复' : '恢复为活跃人员'}
                                        disabled={isOffline || restoringAgentId === agent.id}
                                        onClick={() => void handleRestoreArchivedAgent(agent)}
                                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 text-[10px] font-medium text-foreground transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/10 hover:text-emerald-600 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:text-emerald-400"
                                      >
                                        <ArchiveRestore className="h-3 w-3" />
                                        <span>恢复</span>
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <AgentDetailDrawer
        agent={selectedDetailAgent}
        open={Boolean(selectedDetailAgent)}
        onClose={() => setDetailAgentKey(null)}
        onOpenTerminal={handleOpenAgentTerminal}
        onOpenDm={groupChat ? handleOpenAgentDm : undefined}
        onOpenWorkspace={handleOpenAgentWorkspace}
        onOpenFile={handleOpenAgentFile}
        onSelectProject={handleSelectProject}
        onEditAgent={(agent) => {
          setDetailAgentKey(null);
          setEditingAgent(agent);
        }}
      />

      {createModalOpen && (
        <AgentCreateModal
          open={createModalOpen}
          onClose={() => setCreateModalOpen(false)}
        />
      )}

      {editingAgent && (
        <AgentEditModal
          key={`${editingAgent.nodeId}:${editingAgent.id}:${editingAgent.updatedAt}`}
          open
          agent={editingAgent}
          existingRoles={allExistingRoles}
          onDeleted={(deleted) => {
            if (detailAgentKey === getAgentKey(deleted)) {
              setDetailAgentKey(null);
            }
          }}
          onClose={() => setEditingAgent(null)}
        />
      )}

      {evolvingTarget && (
        <PokemonEvolutionModal
          open
          agent={evolvingTarget.agent}
          evolutions={evolvingTarget.evolutions}
          onClose={() => setEvolvingTarget(null)}
        />
      )}

      <AppContextMenu
        anchor={contextMenu.state?.anchor ?? null}
        items={contextMenuItems}
        onClose={contextMenu.close}
        ariaLabel="团队成员右键菜单"
        testId="sidebar-agent-context-menu"
      />

      <AgentActionConfirmModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
        onConfirm={handleConfirmContextAction}
      />
    </div>
  );
}

export default memo(SidebarAgentsPanel);
