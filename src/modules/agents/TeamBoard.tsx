import { memo, useCallback, useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderKanban,
  MessageCircle,
  Terminal,
  Trash2,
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
import AgentTemplatesModal from '@/modules/agents/AgentTemplatesModal';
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
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  AppContextMenu,
  FridaySelect,
  LLMProviderLogo,
  PixelBusyMatrix,
  PixelCloseIcon,
  PixelDinoMark,
  PixelPlusIcon,
  PixelPokeBallIcon,
  PixelSearchIcon,
  useContextMenu,
  type FridaySelectOption,
} from '@/shared/ui';

type StatusFilter = 'all' | 'busy' | 'idle' | 'offline';

const STATUS_FILTER_OPTIONS: readonly FridaySelectOption[] = [
  { value: 'all', label: '全部状态' },
  { value: 'busy', label: '干活中' },
  { value: 'idle', label: '在线' },
  { value: 'offline', label: '离线' },
];

const MAX_VISIBLE_PROJECTS = 3;

const CANONICAL_ROLE_ORDER = ['总控', '工程全栈', '算法全栈', '项目验收'] as const;
const CANONICAL_ROLE_RANK = new Map<string, number>(
  CANONICAL_ROLE_ORDER.map((role, index) => [role, index]),
);
const PRESET_ROLE_ORDER = new Map<string, number>(
  AGENT_ROLE_PRESETS.map((role, index) => [role, index]),
);

const PROVIDER_DISPLAY_LABELS: Record<string, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

function inferRepoNameFromCwd(cwd: string, availableRepoNames: Set<string>): string | undefined {
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const leaf = normalized.split('/').pop() || '';
  if (availableRepoNames.has(leaf)) return leaf;
  return undefined;
}

function getAgentKey(agent: Pick<AgentRecord, 'id' | 'nodeId'>, selfPeerId?: string): string {
  return `${normalizePeerId(agent.nodeId, selfPeerId)}:${agent.id}`;
}

type DepartmentMeta = {
  nodeId: string;
  label: string;
  isRemote: boolean;
  isOffline: boolean;
};

type DepartmentBoardSection = DepartmentMeta & {
  totalActive: number;
  roleGroups: Array<[string, AgentRecord[]]>;
};

export type TeamBoardProps = {
  /** When embedded inside the unified Workbench page, drops independent scroll container and top filter toolbar. */
  embedded?: boolean;
  /** External search query controlled by the unified Workbench topbar. */
  externalSearchQuery?: string;
  /** External node filter list controlled by the unified Workbench topbar (empty = all nodes). */
  externalSelectedNodeIds?: string[];
};

/** Wide-screen FRIDAY 2.0 Team Board Dockview panel: single-row Linear-style toolbar, department & role sections, and minimalist agent cards. */
function TeamBoard({
  embedded = false,
  externalSearchQuery,
  externalSelectedNodeIds,
}: TeamBoardProps = {}) {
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

  const [deptFilter, setDeptFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createDefaultRole, setCreateDefaultRole] = useState<string | null>(null);
  const [createDefaultNodeId, setCreateDefaultNodeId] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [detailAgentKey, setDetailAgentKey] = useState<string | null>(null);
  const [evolvingTarget, setEvolvingTarget] = useState<{
    agent: AgentRecord;
    evolutions: PokemonEvolutionEdge[];
  } | null>(null);

  const [templatesModalOpen, setTemplatesModalOpen] = useState(false);
  const [templatesModalTab, setTemplatesModalTab] = useState<'global' | 'roles'>('global');
  const [templatesModalRole, setTemplatesModalRole] = useState<string | null>(null);
  const [templatesModalCreatingRole, setTemplatesModalCreatingRole] = useState(false);

  const [restoringAgentKey, setRestoringAgentKey] = useState<string | null>(null);
  const [deletingTarget, setDeletingTarget] = useState<AgentRecord | null>(null);
  const [deletingAgent, setDeletingAgent] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<AgentPendingConfirmAction | null>(null);
  const contextMenu = useContextMenu<AgentRecord>();

  const allAgents = useMemo(() => agentsCtx?.agents ?? [], [agentsCtx?.agents]);
  const roleTemplates = useMemo(() => agentsCtx?.roleTemplates ?? [], [agentsCtx?.roleTemplates]);

  const selectedDetailAgent = useMemo(() => {
    if (!detailAgentKey) return null;
    return allAgents.find((agent) => getAgentKey(agent, selfPeerId) === detailAgentKey) ?? null;
  }, [allAgents, detailAgentKey, selfPeerId]);

  const allExistingRoles = useMemo(() => {
    const set = new Set<string>();
    for (const tpl of roleTemplates) {
      const trimmed = tpl.roleName.trim();
      if (trimmed) set.add(trimmed);
    }
    for (const agent of allAgents) {
      const trimmed = agent.role.trim();
      if (trimmed) set.add(trimmed);
    }
    return Array.from(set);
  }, [allAgents, roleTemplates]);

  const templateSortOrderByRole = useMemo(() => {
    const map = new Map<string, number>();
    roleTemplates.forEach((tpl, index) => {
      const trimmed = tpl.roleName.trim();
      if (trimmed && !map.has(trimmed)) {
        map.set(trimmed, Number.isFinite(tpl.sortOrder) ? tpl.sortOrder : index);
      }
    });
    return map;
  }, [roleTemplates]);

  // Build ordered department list from all paired nodes (including offline mirrors) + any peerIds seen on agents.
  const departments = useMemo<DepartmentMeta[]>(() => {
    const byId = new Map<string, DepartmentMeta>();
    for (const node of nodes) {
      const nid = normalizePeerId(node.id, selfPeerId);
      const remote = isRemoteNode(nid, selfPeerId);
      byId.set(nid, {
        nodeId: nid,
        label: node.displayName?.trim() || (remote ? nid : '本机部门'),
        isRemote: remote,
        isOffline: isNodeOffline(nid),
      });
    }
    for (const agent of allAgents) {
      const nid = normalizePeerId(agent.nodeId, selfPeerId);
      if (byId.has(nid)) continue;
      const remote = isRemoteNode(nid, selfPeerId);
      byId.set(nid, {
        nodeId: nid,
        label: agent.nodeName?.trim() || (remote ? nid : '本机部门'),
        isRemote: remote,
        isOffline: isNodeOffline(nid),
      });
    }
    if (byId.size === 0) {
      byId.set(selfPeerId, {
        nodeId: selfPeerId,
        label: '本机部门',
        isRemote: false,
        isOffline: false,
      });
    }
    return Array.from(byId.values()).sort((a, b) => {
      const aLocal = isLocalNode(a.nodeId, selfPeerId);
      const bLocal = isLocalNode(b.nodeId, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      if (a.isOffline !== b.isOffline) return a.isOffline ? 1 : -1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });
  }, [allAgents, isNodeOffline, nodes, selfPeerId]);

  // Reset department filter automatically when the selected remote node goes offline.
  const effectiveDeptFilter =
    deptFilter !== 'all' && departments.some((dept) => dept.nodeId === deptFilter)
      ? deptFilter
      : 'all';

  const normalizedExternalNodeSet = useMemo(() => {
    if (!externalSelectedNodeIds || externalSelectedNodeIds.length === 0) return null;
    const set = new Set<string>();
    for (const raw of externalSelectedNodeIds) {
      set.add(normalizePeerId(raw, selfPeerId));
    }
    return set.size > 0 ? set : null;
  }, [externalSelectedNodeIds, selfPeerId]);

  const effectiveSearchQuery = externalSearchQuery !== undefined ? externalSearchQuery : searchQuery;
  const normalizedQuery = effectiveSearchQuery.trim().toLowerCase();
  const hasAnyFilter =
    normalizedExternalNodeSet !== null
    || (!embedded && effectiveDeptFilter !== 'all')
    || (!embedded && statusFilter !== 'all')
    || normalizedQuery.length > 0;

  const matchesFilters = (agent: AgentRecord): boolean => {
    const nid = normalizePeerId(agent.nodeId, selfPeerId);
    if (normalizedExternalNodeSet !== null) {
      if (!normalizedExternalNodeSet.has(nid)) return false;
    } else if (!embedded && effectiveDeptFilter !== 'all' && nid !== effectiveDeptFilter) {
      return false;
    }

    if (!embedded && statusFilter !== 'all') {
      const st = isNodeOffline(nid) ? 'offline' : resolveAgentLiveStatus(agent, busySessionIds);
      if (st !== statusFilter) return false;
    }

    if (!normalizedQuery) return true;
    const deptLabel = departments.find((d) => d.nodeId === nid)?.label;
    const pokemonName = resolveAgentPokemonSpec(agent).name;
    const fields: Array<string | null | undefined> = [
      agent.name,
      agent.role,
      agent.nodeName,
      deptLabel,
      pokemonName,
    ];
    for (const proj of agent.projects ?? []) {
      fields.push(proj.projectTitle, proj.projectId);
    }
    for (const proj of agent.archivedProjects ?? []) {
      fields.push(proj.projectTitle);
    }
    for (const task of agent.assignedTasks ?? []) {
      fields.push(task.title);
    }
    return matchesAnyFuzzyField(fields, effectiveSearchQuery);
  };

  const departmentSections = useMemo<DepartmentBoardSection[]>(() => {
    const compareRoles = (roleA: string, roleB: string): number => {
      const canonA = CANONICAL_ROLE_RANK.get(roleA);
      const canonB = CANONICAL_ROLE_RANK.get(roleB);
      if (canonA !== undefined && canonB !== undefined && canonA !== canonB) {
        return canonA - canonB;
      }
      if (canonA !== undefined && canonB === undefined) return -1;
      if (canonA === undefined && canonB !== undefined) return 1;

      const tplRankA = templateSortOrderByRole.get(roleA);
      const tplRankB = templateSortOrderByRole.get(roleB);
      if (tplRankA !== undefined && tplRankB !== undefined && tplRankA !== tplRankB) {
        return tplRankA - tplRankB;
      }
      if (tplRankA !== undefined && tplRankB === undefined) return -1;
      if (tplRankA === undefined && tplRankB !== undefined) return 1;

      const presetA = PRESET_ROLE_ORDER.get(roleA) ?? 999;
      const presetB = PRESET_ROLE_ORDER.get(roleB) ?? 999;
      if (presetA !== presetB) return presetA - presetB;
      return roleA.localeCompare(roleB, 'zh-CN');
    };

    const statusRank = (item: AgentRecord) => {
      const st = resolveAgentLiveStatus(item, busySessionIds);
      if (st === 'busy') return 0;
      if (st === 'idle') return 1;
      return 2;
    };

    const targetDepts =
      normalizedExternalNodeSet !== null
        ? departments.filter((dept) => normalizedExternalNodeSet.has(dept.nodeId))
        : !embedded && effectiveDeptFilter !== 'all'
          ? departments.filter((dept) => dept.nodeId === effectiveDeptFilter)
          : departments;

    const showEmptyDepartments = !normalizedQuery && (embedded || statusFilter === 'all');
    const sections: DepartmentBoardSection[] = [];

    for (const dept of targetDepts) {
      const deptAgents = allAgents.filter(
        (agent) =>
          agent.status !== 'archived'
          && normalizePeerId(agent.nodeId, selfPeerId) === dept.nodeId
          && matchesFilters(agent),
      );

      if (deptAgents.length === 0 && !showEmptyDepartments) continue;

      const roleMap = new Map<string, AgentRecord[]>();
      for (const agent of deptAgents) {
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

      sections.push({
        ...dept,
        totalActive: deptAgents.length,
        roleGroups,
      });
    }

    return sections;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allAgents,
    busySessionIds,
    departments,
    effectiveDeptFilter,
    embedded,
    normalizedExternalNodeSet,
    normalizedQuery,
    statusFilter,
    templateSortOrderByRole,
  ]);

  const totalActiveAgentsCount = useMemo(
    () => departmentSections.reduce((sum, section) => sum + section.totalActive, 0),
    [departmentSections],
  );

  const archivedAgents = useMemo(
    () =>
      allAgents
        .filter((agent) => agent.status === 'archived' && matchesFilters(agent))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allAgents, busySessionIds, departments, effectiveDeptFilter, embedded, normalizedExternalNodeSet, normalizedQuery, statusFilter],
  );

  const openCreateModalForRole = (roleName: string | null, nodeId: string | null = null) => {
    const singleExternalNode =
      normalizedExternalNodeSet && normalizedExternalNodeSet.size === 1
        ? Array.from(normalizedExternalNodeSet)[0] ?? null
        : null;
    setCreateDefaultRole(roleName);
    setCreateDefaultNodeId(nodeId ?? singleExternalNode ?? (effectiveDeptFilter !== 'all' ? effectiveDeptFilter : null));
    setCreateModalOpen(true);
  };

  const openTemplatesModal = (
    tab: 'global' | 'roles',
    roleName: string | null = null,
    creatingRole = false,
  ) => {
    setTemplatesModalTab(tab);
    setTemplatesModalRole(roleName);
    setTemplatesModalCreatingRole(creatingRole);
    setTemplatesModalOpen(true);
  };

  const handleOpenAgentTerminal = (agent: AgentRecord) => {
    const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
    if (isNodeOffline(normalizedNode)) return;
    const activeProject = (agent.projects ?? []).find(
      (proj) => proj.projectStatus !== 'archived',
    );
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
    const activeProject = (agent.projects ?? []).find(
      (proj) => proj.projectStatus !== 'archived',
    );
    const toTaskId =
      agent.id === '_friday' || agent.role === '总控'
        ? '_friday'
        : (activeProject?.projectId ?? agent.id);
    void groupChat.startDmChannel({
      toTaskId,
      toNodeId: normalizedNode,
      toAgentId: agent.id,
      ...(agent.sessionId ? { toSessionId: agent.sessionId } : {}),
    });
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

  const handleRestoreArchivedAgent = async (agent: AgentRecord) => {
    if (!agentsCtx || restoringAgentKey || isNodeOffline(agent.nodeId)) return;
    const key = getAgentKey(agent, selfPeerId);
    setRestoringAgentKey(key);
    try {
      await agentsCtx.updateAgent(agent.id, { status: 'active' }, agent.nodeId);
      await agentsCtx.refreshAgents();
    } finally {
      setRestoringAgentKey(null);
    }
  };

  const handleConfirmDeleteArchivedAgent = async () => {
    if (!agentsCtx || !deletingTarget || isNodeOffline(deletingTarget.nodeId)) return;
    setDeletingAgent(true);
    setDeleteError(null);
    const target = deletingTarget;
    try {
      await agentsCtx.deleteAgent(target.id, target.nodeId);
      if (detailAgentKey === getAgentKey(target, selfPeerId)) {
        setDetailAgentKey(null);
      }
      setDeletingTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除员工失败，请重试');
    } finally {
      setDeletingAgent(false);
    }
  };

  const handleConfirmContextAction = async (action: AgentPendingConfirmAction) => {
    if (!agentsCtx) return;
    const { kind, agent } = action;
    if (isNodeOffline(agent.nodeId)) return;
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
    if (detailAgentKey === getAgentKey(agent, selfPeerId)) {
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
        setDetailAgentKey(getAgentKey(agent, selfPeerId));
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

  const renderAgentCard = (agent: AgentRecord, isArchivedCard = false) => {
    const pokemon = resolveAgentPokemonSpec(agent);
    const isAgentOffline = isNodeOffline(agent.nodeId);
    const liveStatus = isAgentOffline ? 'offline' : resolveAgentLiveStatus(agent, busySessionIds);
    const progression = resolveAgentProgression(agent);
    const canEvolve = !isArchivedCard && !isAgentOffline && progression.availableEvolutions.length > 0;
    const provider = toAgentProvider(agent.provider);
    const providerLabel = PROVIDER_DISPLAY_LABELS[provider] ?? provider.toUpperCase();
    const archivedProjectKeys = new Set(
      (agent.archivedProjects ?? []).map(
        (proj) => `${normalizePeerId(proj.projectNodeId, selfPeerId)}:${proj.projectId}`,
      ),
    );
    const activeProjects = (agent.projects ?? []).filter(
      (proj) =>
        proj.projectStatus !== 'archived'
        && !archivedProjectKeys.has(`${normalizePeerId(proj.projectNodeId, selfPeerId)}:${proj.projectId}`),
    );
    const isCoordinator = agent.id === '_friday' || agent.role === '总控';
    const isIdleUnassigned =
      !isArchivedCard
      && !isAgentOffline
      && agent.status !== 'archived'
      && !isCoordinator
      && activeProjects.length === 0;
    const visibleProjects = activeProjects.slice(0, MAX_VISIBLE_PROJECTS);
    const hiddenProjectCount = Math.max(0, activeProjects.length - visibleProjects.length);
    const cardKey = getAgentKey(agent, selfPeerId);

    return (
      <div
        key={cardKey}
        data-testid={`team-agent-card-${agent.id}`}
        data-agent-status={liveStatus}
        data-node-offline={isAgentOffline ? 'true' : 'false'}
        role="button"
        tabIndex={0}
        onClick={() => setDetailAgentKey(cardKey)}
        onContextMenu={(event) => contextMenu.open(event, agent)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setDetailAgentKey(cardKey);
          }
        }}
        className={`group relative flex cursor-pointer flex-col gap-2.5 overflow-hidden rounded-lg border border-border/70 bg-card px-3.5 py-3 text-left transition-all hover:border-primary/45 hover:shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
          isArchivedCard || isAgentOffline ? 'opacity-70 hover:opacity-95' : ''
        }`}
      >
        {/* Top identity: full-color avatar (live dot/matrix when online; grayed when node offline) + name + Lv + 12px provider icon */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className={isAgentOffline ? 'shrink-0 grayscale' : 'shrink-0'}>
              <PokemonAvatar
                spec={pokemon}
                size="md"
                status={liveStatus}
              />
            </span>
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {agent.name}
              </span>
              <span
                data-testid={`team-card-level-${agent.id}`}
                data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                title={`Lv.${progression.level} · ${progression.exp.toLocaleString()} EXP`}
                className={`font-pixel shrink-0 rounded-[2px] border px-1 py-0.5 text-[8px] leading-none tabular-nums ${
                  progression.isMaxLevel
                    ? 'border-amber-400/75 bg-amber-400/20 text-amber-600 shadow-[0_0_6px_rgba(245,158,11,0.35)] dark:text-amber-300'
                    : 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                }`}
              >
                Lv.{progression.level}
              </span>
              <span
                data-testid={`team-card-provider-${agent.id}`}
                title={providerLabel}
                aria-label={providerLabel}
                className="inline-flex shrink-0 items-center opacity-70"
              >
                <LLMProviderLogo provider={provider} className="h-3 w-3 shrink-0" />
              </span>
              {isAgentOffline && (
                <span
                  data-testid={`team-card-offline-badge-${agent.id}`}
                  title="所属节点当前离线，仅支持只读查看"
                  className="shrink-0 rounded-[2px] border border-border/75 bg-muted/65 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                >
                  离线只读
                </span>
              )}
              {isIdleUnassigned && (
                <span
                  data-testid={`team-card-idle-badge-${agent.id}`}
                  title="当前未绑定活跃项目"
                  className="shrink-0 rounded-[2px] border border-border/70 bg-muted/60 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground/85"
                >
                  空闲
                </span>
              )}
            </div>
          </div>

          {/* Right actions: golden Evolve button (always visible when ready) + hover icon actions */}
          <div
            className="flex shrink-0 items-center gap-1"
            onClick={(event) => event.stopPropagation()}
          >
            {canEvolve && (
              <button
                type="button"
                data-testid={`team-card-evolve-${agent.id}`}
                title="已达到进化条件，点击触发进化演出"
                onClick={() =>
                  setEvolvingTarget({
                    agent,
                    evolutions: progression.availableEvolutions,
                  })
                }
                className="animate-pulse rounded-none border border-amber-400/80 bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 shadow-[0_0_8px_rgba(245,158,11,0.35)] transition-colors hover:bg-amber-400/35 dark:text-amber-200"
              >
                进化
              </button>
            )}

            <div
              className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                isArchivedCard
                  ? 'opacity-80 group-hover:opacity-100'
                  : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100'
              }`}
            >
              {isArchivedCard ? (
                <>
                  <button
                    type="button"
                    data-testid={`team-card-restore-${agent.id}`}
                    aria-label="恢复在职"
                    title={isAgentOffline ? '所属节点离线，无法恢复' : '恢复在职'}
                    disabled={isAgentOffline || restoringAgentKey === cardKey}
                    onClick={() => void handleRestoreArchivedAgent(agent)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-emerald-600 transition-colors hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:opacity-40 dark:text-emerald-300"
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`team-card-delete-${agent.id}`}
                    aria-label="删除员工"
                    title={isAgentOffline ? '所属节点离线，无法删除' : '永久删除已归档员工'}
                    disabled={isAgentOffline}
                    onClick={() => {
                      setDeleteError(null);
                      setDeletingTarget(agent);
                    }}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid={`team-card-terminal-${agent.id}`}
                    aria-label={agent.sessionId ? '打开终端会话' : '启动终端'}
                    title={isAgentOffline ? '所属节点离线，无法打开终端' : (agent.sessionId ? '打开终端会话' : '启动终端')}
                    disabled={isAgentOffline}
                    onClick={() => handleOpenAgentTerminal(agent)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                  </button>
                  {groupChat && (
                    <button
                      type="button"
                      data-testid={`team-card-dm-${agent.id}`}
                      aria-label={isAgentOffline ? '查看单聊历史' : '发起单聊'}
                      title={isAgentOffline ? '查看私聊历史（离线只读）' : '发起单聊'}
                      onClick={() => handleOpenAgentDm(agent)}
                      className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <MessageCircle className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Active project tags (rendered only when projects exist) */}
        {visibleProjects.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleProjects.map((proj) => {
              const isPm = proj.memberRole === 'pm';
              return (
                <button
                  key={`${proj.projectNodeId}:${proj.projectId}`}
                  type="button"
                  data-testid={`team-card-project-${agent.id}-${proj.projectId}`}
                  title={`跳转到项目「${proj.projectTitle}」工作台`}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleSelectProject(proj.projectId, proj.projectNodeId);
                  }}
                  className={`inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] transition-colors ${
                    isPm
                      ? 'border-amber-500/50 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                      : 'border-border/65 bg-muted/35 text-foreground/85 hover:border-primary/45 hover:bg-accent/70'
                  }`}
                >
                  {isPm && (
                    <span className="font-pixel rounded-[2px] bg-amber-500/20 px-1 text-[8px] font-semibold uppercase leading-tight text-amber-700 dark:text-amber-300">
                      PM
                    </span>
                  )}
                  <FolderKanban className="h-3 w-3 shrink-0 opacity-65" />
                  <span className="truncate">{proj.projectTitle}</span>
                </button>
              );
            })}
            {hiddenProjectCount > 0 && (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                +{hiddenProjectCount}
              </span>
            )}
          </div>
        )}

        {/* Flush full-width 2px RPG EXP bar along card bottom edge */}
        <div
          role="progressbar"
          aria-label={`${agent.name} 经验进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progression.levelProgressPct}
          title={
            progression.isMaxLevel
              ? `Lv.${progression.level} MAX · ${progression.exp.toLocaleString('en-US')} EXP`
              : `Lv.${progression.level} · ${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP`
          }
          data-testid={`team-card-exp-bar-${agent.id}`}
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-muted/50"
        >
          <div
            className={`h-full transition-all duration-300 ${
              progression.isMaxLevel
                ? 'bg-gradient-to-r from-amber-400 to-yellow-300'
                : 'bg-sky-500/85'
            }`}
            style={{ width: `${progression.levelProgressPct}%` }}
          />
        </div>
      </div>
    );
  };

  const isLoading = agentsCtx?.isLoading ?? false;

  return (
    <div
      data-testid="team-board"
      data-embedded={embedded ? 'true' : 'false'}
      className={
        embedded
          ? 'flex w-full flex-col'
          : 'flex h-full min-h-0 flex-col overflow-hidden bg-background'
      }
    >
      {embedded ? (
        <div
          data-testid="team-embedded-header"
          className="mb-3 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">团队</h2>
            <span
              data-testid="team-embedded-count"
              className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground"
            >
              {totalActiveAgentsCount}
            </span>
            {normalizedExternalNodeSet?.size === 1 && departmentSections.length === 1 && departmentSections[0]?.isOffline && (
              <span
                data-testid={`team-dept-offline-${departmentSections[0].nodeId}`}
                className="shrink-0 rounded-[2px] border border-border/75 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
              >
                离线
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="team-board-templates-button"
              onClick={() => openTemplatesModal('global', null, false)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              <span>提示词模板</span>
            </button>

            <button
              type="button"
              data-testid="team-board-create-button"
              onClick={() => openCreateModalForRole(null)}
              className="friday-pixel-btn inline-flex h-7 items-center gap-1 bg-primary/90 px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary"
            >
              <PixelPlusIcon className="h-3 w-3" />
              <span>新建人员</span>
            </button>
          </div>
        </div>
      ) : (
        /* Clean Linear-style Single-Row Top Toolbar */
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2">
          {/* Left: Department segmented toggle + compact status select + search */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="按部门筛选"
              className="inline-flex h-7 items-center rounded-md border border-input bg-background p-0.5 text-xs"
            >
              <button
                type="button"
                data-testid="team-filter-dept-all"
                aria-pressed={effectiveDeptFilter === 'all'}
                onClick={() => setDeptFilter('all')}
                className={`h-full rounded px-2 font-medium transition-colors ${
                  effectiveDeptFilter === 'all'
                    ? 'bg-primary/15 text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                全部
              </button>
              {departments.map((dept) => (
                <button
                  key={dept.nodeId}
                  type="button"
                  data-testid={`team-filter-dept-${dept.nodeId}`}
                  aria-pressed={effectiveDeptFilter === dept.nodeId}
                  onClick={() => setDeptFilter(dept.nodeId)}
                  className={`inline-flex h-full items-center gap-1 rounded px-2 font-medium transition-colors ${
                    effectiveDeptFilter === dept.nodeId
                      ? 'bg-primary/15 text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <PixelPokeBallIcon className="h-3 w-3 shrink-0" />
                  <span className="max-w-[130px] truncate">{dept.label}</span>
                </button>
              ))}
            </div>

            <FridaySelect
              ariaLabel="按状态筛选"
              data-testid="team-filter-status-select"
              size="sm"
              value={statusFilter}
              options={STATUS_FILTER_OPTIONS}
              onChange={(nextValue) => setStatusFilter(nextValue as StatusFilter)}
              className="min-w-[92px]"
            />

            <div className="relative">
              <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                data-testid="team-board-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索人员、职能、项目…"
                className="h-7 w-40 rounded-md border border-input bg-background pl-8 pr-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none sm:w-52"
              />
            </div>
          </div>

          {/* Right: Templates + +Member */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="team-board-templates-button"
              onClick={() => openTemplatesModal('global', null, false)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              <span>模板</span>
            </button>

            <button
              type="button"
              data-testid="team-board-create-button"
              onClick={() => openCreateModalForRole(null)}
              className="friday-pixel-btn inline-flex h-7 items-center gap-1 bg-primary/90 px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary"
            >
              <PixelPlusIcon className="h-3 w-3" />
              <span>人员</span>
            </button>
          </div>
        </header>
      )}

      {/* Main Department -> Role Card Wall */}
      <div className={embedded ? '' : 'min-h-0 flex-1 overflow-y-auto px-5 py-4'}>
        {isLoading && departmentSections.length === 0 && archivedAgents.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
            正在加载团队成员…
          </div>
        ) : departmentSections.length === 0 && archivedAgents.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
            <PixelDinoMark className="h-8 w-auto text-muted-foreground/30" />
            <p className="text-xs text-muted-foreground">
              {hasAnyFilter ? '没有符合筛选条件的团队人员' : '还没有团队人员，新建一位开始协作'}
            </p>
            {!hasAnyFilter && (
              <button
                type="button"
                onClick={() => openCreateModalForRole(null)}
                className="friday-pixel-btn mt-1 inline-flex h-7 items-center gap-1 bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建人员</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-8">
            {departmentSections.map((dept, deptIndex) => {
              // When embedded in the unified Workbench and already scoped to a single node by the topbar NodePillSwitcher,
              // omit the redundant duplicate node heading directly under "团队".
              const hideRedundantDeptHeader =
                embedded
                && departmentSections.length === 1
                && normalizedExternalNodeSet !== null
                && normalizedExternalNodeSet.size === 1;
              return (
              <section
                key={dept.nodeId}
                data-testid={`team-dept-section-${dept.nodeId}`}
                className={`space-y-4 ${deptIndex > 0 ? 'border-t border-border/60 pt-6' : ''}`}
              >
                {/* Minimalist Department Divider Header: MAC/WIN badge + name + headcount + offline pill */}
                {!hideRedundantDeptHeader && (
                  <div className="flex items-center gap-2">
                    <span
                      data-testid={`team-dept-node-${dept.nodeId}`}
                      className={`font-pixel shrink-0 rounded-[2px] border px-1.5 py-0.5 text-[9px] leading-none ${
                        dept.isOffline
                          ? 'border-border/75 bg-muted/75 text-muted-foreground'
                          : dept.isRemote
                            ? 'border-amber-500/45 bg-amber-500/10 text-amber-600 dark:text-amber-300'
                            : 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                      }`}
                    >
                      {formatPlatformBadge(
                        nodes.find((n) => normalizePeerId(n.id, selfPeerId) === dept.nodeId)?.platform,
                        dept.isRemote,
                      )}
                    </span>
                    <h2
                      className={`truncate text-sm font-semibold ${
                        dept.isOffline ? 'text-muted-foreground' : 'text-foreground'
                      }`}
                    >
                      {dept.label}
                    </h2>
                    {dept.isOffline && (
                      <span
                        data-testid={`team-dept-offline-${dept.nodeId}`}
                        className="shrink-0 rounded-[2px] border border-border/75 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                      >
                        离线
                      </span>
                    )}
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {dept.totalActive}
                    </span>
                  </div>
                )}

                {/* Role groups inside this department (or compact empty state for 0-member online nodes) */}
                {dept.roleGroups.length === 0 ? (
                  <p
                    data-testid={`team-dept-empty-${dept.nodeId}`}
                    className="rounded-md border border-dashed border-border/60 px-3 py-3 text-xs text-muted-foreground/75"
                  >
                    暂无成员
                  </p>
                ) : (
                  <div className="space-y-5">
                    {dept.roleGroups.map(([roleName, roleAgents]) => (
                      <div
                        key={`${dept.nodeId}:${roleName}`}
                        data-testid={`team-role-section-${roleName}`}
                        data-dept-id={dept.nodeId}
                        className="space-y-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <h3 className="truncate text-xs font-medium text-muted-foreground">
                            {roleName}
                          </h3>
                          <span className="text-[11px] tabular-nums text-muted-foreground/70">
                            {roleAgents.length}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                          {roleAgents.map((agent) => renderAgentCard(agent, false))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              );
            })}

            {/* Bottom Collapsible Archived Agents Drawer (aligned with KanbanBoard) */}
            {archivedAgents.length > 0 && (
              <div className="mt-5">
                <div aria-hidden="true" className="friday-pixel-divider mb-3" />
                <button
                  type="button"
                  data-testid="team-archived-toggle"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((prev) => !prev)}
                  className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                >
                  {archivedExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <Archive className="h-3.5 w-3.5 shrink-0 opacity-80" />
                  <span>已归档</span>
                  <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                    {archivedAgents.length}
                  </span>
                </button>

                {archivedExpanded && (
                  <section
                    data-testid="team-archived-section"
                    className="mt-2.5"
                  >
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                      {archivedAgents.map((agent) => renderAgentCard(agent, true))}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right-hand Agent Detail Drawer (Lane 3) */}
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

      {/* Database Templates Manager Modal (Lane 3) */}
      <AgentTemplatesModal
        open={templatesModalOpen}
        onClose={() => {
          setTemplatesModalOpen(false);
          setTemplatesModalCreatingRole(false);
        }}
        initialTab={templatesModalTab}
        initialRoleName={templatesModalRole}
        initialCreatingRole={templatesModalCreatingRole}
        onTemplatesChanged={() => {
          void agentsCtx?.refreshTemplates();
          void agentsCtx?.refreshAgents();
        }}
      />

      {/* Create Agent Modal */}
      {createModalOpen && (
        <AgentCreateModal
          key={`team-create-${createDefaultNodeId ?? 'default'}-${createDefaultRole ?? 'default'}`}
          open={createModalOpen}
          defaultRole={createDefaultRole}
          defaultNodeId={createDefaultNodeId}
          onClose={() => {
            setCreateModalOpen(false);
            setCreateDefaultRole(null);
            setCreateDefaultNodeId(null);
          }}
        />
      )}

      {/* Edit Agent Modal */}
      {editingAgent && (
        <AgentEditModal
          key={`${editingAgent.nodeId}:${editingAgent.id}`}
          open={Boolean(editingAgent)}
          agent={editingAgent}
          existingRoles={allExistingRoles}
          onDeleted={(deleted) => {
            if (detailAgentKey === getAgentKey(deleted, selfPeerId)) {
              setDetailAgentKey(null);
            }
          }}
          onClose={() => setEditingAgent(null)}
        />
      )}

      {/* Permanent Delete Archived Agent Confirmation Modal */}
      {deletingTarget && (
        <div
          data-testid="team-delete-agent-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`删除已归档员工「${deletingTarget.name}」`}
          className="fixed inset-0 z-[9600] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
          onClick={() => {
            if (!deletingAgent) setDeletingTarget(null);
          }}
        >
          <div
            className="w-full max-w-sm overflow-hidden rounded-lg border border-border/80 bg-card shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border/70 px-4 py-3">
              <div className="flex items-center gap-2 text-destructive">
                <Trash2 className="h-4 w-4" />
                <h2 className="text-sm font-semibold">删除已归档员工</h2>
              </div>
              <button
                type="button"
                aria-label="关闭删除确认弹窗"
                disabled={deletingAgent}
                onClick={() => setDeletingTarget(null)}
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <PixelCloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-3 p-4 text-xs">
              <p className="font-medium text-foreground">
                确认永久删除已归档员工「{deletingTarget.name}」？
              </p>
              <p className="leading-relaxed text-muted-foreground">
                永久移除该已归档员工记录，本地文档目录保留不删。
              </p>
              {deleteError && (
                <p data-testid="team-delete-agent-error" className="text-destructive">
                  {deleteError}
                </p>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="team-delete-agent-cancel"
                  disabled={deletingAgent}
                  onClick={() => setDeletingTarget(null)}
                  className="h-8 rounded-md border border-border/75 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="team-delete-agent-confirm"
                  disabled={deletingAgent}
                  onClick={() => void handleConfirmDeleteArchivedAgent()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-destructive px-3.5 text-xs font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {deletingAgent && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                  <span>确认删除</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GBA Pixel Evolution Cutscene Modal */}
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
        testId="team-agent-context-menu"
      />

      <AgentActionConfirmModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
        onConfirm={handleConfirmContextAction}
      />
    </div>
  );
}

export default memo(TeamBoard);
