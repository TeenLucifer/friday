import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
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
import {
  getPokemonEasterEggTitle,
  PixelBusyMatrix,
  PokemonAvatar,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks } from '@/modules/tasks';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  AppContextMenu,
  FridaySelect,
  PixelDinoMark,
  PixelExpBar,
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
  /** When embedded inside a tabbed Workbench host that hoists the action buttons, hides the embedded section header. */
  hideEmbeddedHeader?: boolean;
  /** External search query controlled by the unified Workbench topbar. */
  externalSearchQuery?: string;
  /** External node filter list controlled by the unified Workbench topbar (empty = all nodes). */
  externalSelectedNodeIds?: string[];
};

/** Wide-screen FRIDAY 2.0 Team Board Dockview panel: single-row Linear-style toolbar, department & role sections, and minimalist agent cards. */
function TeamBoard({
  embedded = false,
  hideEmbeddedHeader = false,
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
  const [pendingConfirmAction, setPendingConfirmAction] = useState<AgentPendingConfirmAction | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [toolbarPortalTarget, setToolbarPortalTarget] = useState<HTMLElement | null>(null);
  const [isActiveWorkbenchTab, setIsActiveWorkbenchTab] = useState(true);
  const externalReturnToRef = useRef<unknown>(null);
  const openedViaExternalNavRef = useRef(false);
  const contextMenu = useContextMenu<AgentRecord>();

  useLayoutEffect(() => {
    if (!embedded || hideEmbeddedHeader || typeof document === 'undefined') {
      setToolbarPortalTarget(null);
      return undefined;
    }
    const syncPortalState = () => {
      const slot = document.getElementById('friday-workbench-toolbar-actions');
      setToolbarPortalTarget((prev) => (prev === slot ? prev : slot));
      const sectionEl = rootRef.current?.closest('[data-testid="workbench-team-board-section"]');
      const nextActive = !sectionEl || sectionEl.getAttribute('data-active') !== 'false';
      setIsActiveWorkbenchTab((prev) => (prev === nextActive ? prev : nextActive));
    };
    syncPortalState();
    const sectionEl = rootRef.current?.closest('[data-testid="workbench-team-board-section"]');
    let sectionObserver: MutationObserver | null = null;
    if (sectionEl) {
      sectionObserver = new MutationObserver(syncPortalState);
      sectionObserver.observe(sectionEl, {
        attributes: true,
        attributeFilter: ['data-active'],
      });
    }
    const rafId = typeof window !== 'undefined' && !document.getElementById('friday-workbench-toolbar-actions')
      ? window.requestAnimationFrame(syncPortalState)
      : null;
    return () => {
      sectionObserver?.disconnect();
      if (rafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [embedded, hideEmbeddedHeader]);

  const allAgents = useMemo(() => agentsCtx?.agents ?? [], [agentsCtx?.agents]);
  const roleTemplates = useMemo(() => agentsCtx?.roleTemplates ?? [], [agentsCtx?.roleTemplates]);

  useEffect(() => {
    const handleOpenDetail = (event: Event) => {
      const detail = (
        event as CustomEvent<{ kind?: string; id?: string; nodeId?: string; returnTo?: unknown }>
      ).detail;
      if (detail?.kind !== 'agent' || !detail.id) return;
      openedViaExternalNavRef.current = true;
      externalReturnToRef.current = detail.returnTo ?? null;
      const targetNode = detail.nodeId ? normalizePeerId(detail.nodeId, selfPeerId) : null;
      const matched = allAgents.find(
        (candidate) =>
          candidate.id === detail.id
          && (!targetNode || normalizePeerId(candidate.nodeId, selfPeerId) === targetNode),
      );
      if (matched) {
        setDetailAgentKey(getAgentKey(matched, selfPeerId));
      } else if (targetNode) {
        setDetailAgentKey(`${targetNode}:${detail.id}`);
      } else {
        setDetailAgentKey(`:${detail.id}`);
      }
    };
    window.addEventListener('friday:open-workbench-detail', handleOpenDetail);
    return () => window.removeEventListener('friday:open-workbench-detail', handleOpenDetail);
  }, [allAgents, selfPeerId]);

  const selectedDetailAgent = useMemo(() => {
    if (!detailAgentKey) return null;
    if (detailAgentKey.startsWith(':')) {
      const targetId = detailAgentKey.slice(1);
      return allAgents.find((agent) => agent.id === targetId) ?? null;
    }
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
        inferredRepo || targetCwd || undefined,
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
    const visibleProjects = activeProjects.slice(0, MAX_VISIBLE_PROJECTS);
    const hiddenProjectCount = Math.max(0, activeProjects.length - visibleProjects.length);
    const isRealPm = activeProjects.some((proj) => String(proj.memberRole).toLowerCase() === 'pm');
    const easterEggTitle = getPokemonEasterEggTitle(pokemon.id);
    const cardKey = getAgentKey(agent, selfPeerId);
    const isCardSelected = detailAgentKey === cardKey;
    const isOfflineVisual = isArchivedCard || isAgentOffline;

    return (
      <div
        key={cardKey}
        data-testid={`team-agent-card-${agent.id}`}
        data-agent-status={liveStatus}
        data-node-offline={isAgentOffline ? 'true' : 'false'}
        data-selected={isCardSelected ? 'true' : 'false'}
        role="button"
        tabIndex={0}
        onClick={() => setDetailAgentKey(cardKey)}
        onContextMenu={(event) => contextMenu.open(event, agent)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setDetailAgentKey(cardKey);
          }
        }}
        style={{ clipPath: 'none' }}
        className={`friday-gba-card group relative flex min-h-[132px] cursor-pointer flex-col justify-between overflow-visible px-[17px] pb-[14px] pt-[16px] text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
          isOfflineVisual ? 'opacity-85 hover:opacity-100' : ''
        }`}
      >
        {/* Top identity: top-left straddling pixel Pokéball + 52px sprite (56px slot) + 3-line text stack */}
        <div className="flex items-start gap-4">
          <div className="relative flex w-[56px] shrink-0 items-center justify-center">
            <img
              src="/favicon.svg"
              alt=""
              aria-hidden="true"
              draggable={false}
              data-testid={`team-card-pokeball-${agent.id}`}
              className="pointer-events-none absolute -left-[24px] -top-[22px] h-[44px] w-[44px] select-none opacity-80 saturate-[0.55] [image-rendering:pixelated]"
            />
            <span
              data-offline-sprite={isOfflineVisual ? 'true' : 'false'}
              className={`relative z-[1] shrink-0 translate-x-[4px] translate-y-[5px] ${
                isOfflineVisual ? 'opacity-75 saturate-[0.35]' : ''
              }`}
            >
              <PokemonAvatar
                spec={pokemon}
                size="lg"
                boxClassName="h-[52px] w-[52px]"
                status={null}
              />
            </span>
            {liveStatus === 'busy' && (
              <span
                aria-hidden="true"
                data-avatar-status-badge="busy"
                className="pointer-events-none absolute -bottom-0.5 right-0 z-[2] inline-flex h-[18px] w-[18px] items-center justify-center rounded-[2px] bg-[var(--surface-bubble)] p-0.5 ring-1 ring-emerald-500/40"
              >
                <PixelBusyMatrix className="h-[14px] w-[14px]" />
              </span>
            )}
          </div>

          <div className="min-w-0 flex-1">
            {/* Row 1: Name + real PM + Pokémon ID Easter-egg gold title | Right-aligned immovable LV */}
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="truncate text-[15px] font-semibold leading-snug text-foreground">
                  {agent.name}
                </span>
                {isRealPm && (
                  <span
                    data-testid={`team-card-pm-${agent.id}`}
                    className="font-pixel shrink-0 text-[11px] leading-none text-[var(--gba-gold-text)]"
                  >
                    PM
                  </span>
                )}
                {easterEggTitle && (
                  <span
                    data-testid={`team-card-easter-egg-${agent.id}`}
                    className="shrink-0 text-[14px] font-medium leading-none text-[var(--gba-gold-text)]"
                  >
                    {easterEggTitle}
                  </span>
                )}
              </div>

              <span
                data-testid={`team-card-level-${agent.id}`}
                data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                title={`LV.${progression.level} · ${progression.exp.toLocaleString()} EXP`}
                className={`font-pixel shrink-0 text-[14px] leading-none tabular-nums ${
                  progression.isMaxLevel
                    ? 'text-[var(--gba-gold-text)]'
                    : 'text-foreground'
                }`}
              >
                LV.{progression.level}
              </span>
            </div>

            {/* Row 2: 12px Role + busy/offline text | Hover quick actions (never crowds LV) */}
            <div className="mt-1 flex min-h-[20px] items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[12px] leading-tight text-muted-foreground">
                <span className="truncate">{agent.role || '成员'}</span>
                {liveStatus === 'busy' && (
                  <>
                    <span aria-hidden="true" className="shrink-0 opacity-60">·</span>
                    <span
                      data-testid={`team-card-status-text-${agent.id}`}
                      className="shrink-0 font-medium text-[var(--gba-green)]"
                    >
                      工作中
                    </span>
                  </>
                )}
                {isAgentOffline && (
                  <>
                    <span aria-hidden="true" className="shrink-0 opacity-60">·</span>
                    <span
                      data-testid={`team-card-offline-badge-${agent.id}`}
                      title="所属节点当前离线，仅支持只读查看"
                      className="shrink-0 text-muted-foreground"
                    >
                      离线
                    </span>
                  </>
                )}
              </div>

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
                    className="animate-pulse rounded-sm bg-[var(--gba-warm)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--gba-gold-text)] ring-1 ring-[var(--gba-gold-fill)] transition-opacity hover:opacity-90"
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
                        className="inline-flex h-5 w-5 items-center justify-center rounded text-emerald-600 transition-colors hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:opacity-40 dark:text-emerald-300"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`team-card-delete-${agent.id}`}
                        aria-label="删除员工"
                        title={isAgentOffline ? '所属节点离线，无法删除' : '永久删除已归档员工'}
                        disabled={isAgentOffline}
                        onClick={() => setPendingConfirmAction({ kind: 'delete', agent })}
                        className="inline-flex h-5 w-5 items-center justify-center rounded text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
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
                        className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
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
                          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <MessageCircle className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Row 3: 12px plain project links without gray capsule pills */}
            {visibleProjects.length > 0 && (
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-tight text-muted-foreground">
                {visibleProjects.map((proj, projIndex) => (
                  <span
                    key={`${proj.projectNodeId}:${proj.projectId}`}
                    className="inline-flex min-w-0 max-w-full items-center gap-1.5"
                  >
                    {projIndex > 0 && <span aria-hidden="true" className="opacity-45">·</span>}
                    <button
                      type="button"
                      data-testid={`team-card-project-${agent.id}-${proj.projectId}`}
                      title={`跳转到项目「${proj.projectTitle}」工作台`}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleSelectProject(proj.projectId, proj.projectNodeId);
                      }}
                      className="max-w-full truncate text-left text-muted-foreground transition-colors hover:text-primary"
                    >
                      {proj.projectTitle}
                    </button>
                  </span>
                ))}
                {hiddenProjectCount > 0 && (
                  <span
                    data-testid={`team-card-project-overflow-${agent.id}`}
                    className="shrink-0 tabular-nums text-muted-foreground/80"
                  >
                    +{hiddenProjectCount}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Standard GBA Segmented Pixel EXP bar flowing inside card (14px from card bottom) */}
        <div
          aria-label={`${agent.name} 经验进度`}
          aria-valuenow={progression.levelProgressPct}
          title={
            progression.isMaxLevel
              ? `LV.${progression.level} MAX · ${progression.exp.toLocaleString('en-US')} EXP`
              : `LV.${progression.level} · ${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP`
          }
          data-testid={`team-card-exp-bar-${agent.id}`}
          className="mt-[13px] w-full"
        >
          <PixelExpBar
            progress={progression.levelProgressPct}
            isMaxLevel={progression.isMaxLevel}
          />
        </div>
      </div>
    );
  };

  const isLoading = agentsCtx?.isLoading ?? false;

  const toolbarActionButtons = (
    <>
      <button
        type="button"
        data-testid="team-board-templates-button"
        onClick={() => openTemplatesModal('global', null, false)}
        className="friday-gba-btn-secondary inline-flex h-10 items-center justify-center px-4 text-[14px] font-medium"
      >
        <span>提示词模板</span>
      </button>

      <button
        type="button"
        data-testid="team-board-create-button"
        onClick={() => openCreateModalForRole(null)}
        className="friday-gba-btn-primary inline-flex h-10 items-center justify-center gap-1.5 px-4 text-[14px] font-medium"
      >
        <PixelPlusIcon className="h-3.5 w-3.5" />
        <span>新建人员</span>
      </button>
    </>
  );

  return (
    <div
      ref={rootRef}
      data-testid="team-board"
      data-embedded={embedded ? 'true' : 'false'}
      className={
        embedded
          ? 'flex w-full flex-col'
          : 'flex h-full min-h-0 flex-col overflow-hidden bg-[var(--surface-chat)]'
      }
    >
      {embedded ? (
        hideEmbeddedHeader ? null : toolbarPortalTarget ? (
          isActiveWorkbenchTab ? createPortal(toolbarActionButtons, toolbarPortalTarget) : null
        ) : (
          <div
            data-testid="team-embedded-header"
            className="mx-auto mb-3 flex w-full max-w-[1240px] flex-wrap items-center justify-end gap-2"
          >
            {normalizedExternalNodeSet?.size === 1 && departmentSections.length === 1 && departmentSections[0]?.isOffline && (
              <span
                data-testid={`team-dept-offline-${departmentSections[0].nodeId}`}
                className="mr-auto shrink-0 rounded-sm bg-[var(--surface-bubble)] px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
              >
                离线
              </span>
            )}
            {toolbarActionButtons}
          </div>
        )
      ) : (
        /* Clean Linear-style Single-Row Top Toolbar (standalone mode) */
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-6 py-3">
          {/* Left: Department segmented toggle + compact status select + search */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="按部门筛选"
              className="inline-flex h-9 items-center rounded-sm bg-[var(--surface-bubble)] p-0.5 text-xs"
            >
              <button
                type="button"
                data-testid="team-filter-dept-all"
                aria-pressed={effectiveDeptFilter === 'all'}
                onClick={() => setDeptFilter('all')}
                className={`h-full rounded-sm px-2.5 font-medium transition-colors ${
                  effectiveDeptFilter === 'all'
                    ? 'bg-[var(--surface-active)] text-foreground'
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
                  className={`inline-flex h-full items-center gap-1 rounded-sm px-2.5 font-medium transition-colors ${
                    effectiveDeptFilter === dept.nodeId
                      ? 'bg-[var(--surface-active)] text-foreground'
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
              <PixelSearchIcon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                data-testid="team-board-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索人员…"
                className="friday-gba-input h-10 w-52 pl-9 pr-3 text-[14px] sm:w-[244px]"
              />
            </div>
          </div>

          {/* Right: Templates + +Member */}
          <div className="flex flex-wrap items-center gap-2">
            {toolbarActionButtons}
          </div>
        </header>
      )}

      {/* Main Department -> Role Card Wall (1240px centered container) */}
      <div className={embedded ? 'mx-auto w-full max-w-[1240px] pt-4' : 'min-h-0 flex-1 overflow-y-auto px-6 py-8'}>
        <div className={embedded ? '' : 'mx-auto w-full max-w-[1240px]'}>
          {isLoading && departmentSections.length === 0 && archivedAgents.length === 0 ? (
            <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
              正在加载团队成员…
            </div>
          ) : departmentSections.length === 0 && archivedAgents.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
              <PixelDinoMark className="h-8 w-auto text-muted-foreground/30" />
              <p className="text-sm text-muted-foreground">
                {hasAnyFilter ? '没有符合筛选条件的团队人员' : '还没有团队人员，新建一位开始协作'}
              </p>
              {!hasAnyFilter && (
                <button
                  type="button"
                  onClick={() => openCreateModalForRole(null)}
                  className="friday-gba-btn-primary mt-1 inline-flex h-10 items-center gap-1.5 px-4 text-[14px] font-medium"
                >
                  <PixelPlusIcon className="h-3.5 w-3.5" />
                  <span>新建人员</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-6">
              {departmentSections.map((dept, deptIndex) => {
                // When embedded in the unified Workbench and already scoped to a single node by the topbar NodePillSwitcher,
                // omit the redundant duplicate node heading directly under topbar.
                const hideRedundantDeptHeader =
                  embedded
                  && departmentSections.length === 1
                  && normalizedExternalNodeSet !== null
                  && normalizedExternalNodeSet.size === 1;
                return (
                <section
                  key={dept.nodeId}
                  data-testid={`team-dept-section-${dept.nodeId}`}
                  className={`space-y-5 ${deptIndex > 0 ? 'border-t border-[var(--surface-hairline)] pt-6' : ''}`}
                >
                  {/* Minimalist Department Divider Header: MAC/WIN badge + name + headcount + offline pill */}
                  {!hideRedundantDeptHeader && (
                    <div className="flex items-center gap-2">
                      <span
                        data-testid={`team-dept-node-${dept.nodeId}`}
                        className={`shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none ${
                          dept.isOffline
                            ? 'bg-[var(--surface-bubble)] text-muted-foreground'
                            : dept.isRemote
                              ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                              : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                        }`}
                      >
                        {formatPlatformBadge(
                          nodes.find((n) => normalizePeerId(n.id, selfPeerId) === dept.nodeId)?.platform,
                          dept.isRemote,
                        )}
                      </span>
                      <h2
                        className={`truncate text-[16px] font-semibold ${
                          dept.isOffline ? 'text-muted-foreground' : 'text-foreground'
                        }`}
                      >
                        {dept.label}
                      </h2>
                      {dept.isOffline && (
                        <span
                          data-testid={`team-dept-offline-${dept.nodeId}`}
                          className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
                        >
                          离线
                        </span>
                      )}
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {dept.totalActive}
                      </span>
                    </div>
                  )}

                  {hideRedundantDeptHeader && dept.isOffline && (
                    <div className="flex items-center gap-2">
                      <span
                        data-testid={`team-dept-offline-${dept.nodeId}`}
                        className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
                      >
                        离线
                      </span>
                    </div>
                  )}

                  {/* Role groups inside this department (or compact empty state for 0-member online nodes) */}
                  {dept.roleGroups.length === 0 ? (
                    <p
                      data-testid={`team-dept-empty-${dept.nodeId}`}
                      className="py-2 text-xs text-muted-foreground/75"
                    >
                      暂无成员
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {dept.roleGroups.map(([roleName, roleAgents]) => (
                        <div
                          key={`${dept.nodeId}:${roleName}`}
                          data-testid={`team-role-section-${roleName}`}
                          data-dept-id={dept.nodeId}
                          className="space-y-3"
                        >
                          <div className="flex min-h-[36px] items-center gap-2">
                            <h3 className="truncate text-[18px] font-semibold leading-9 text-foreground">
                              {roleName}
                            </h3>
                          </div>

                          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                            {roleAgents.map((agent) => renderAgentCard(agent, false))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                );
              })}

              {/* Bottom Collapsible Archived Agents Row (`已归档` ... `N 人 >`) */}
              {archivedAgents.length > 0 && (
                <div className="mt-4 border-t border-[var(--surface-hairline)] pt-2">
                  <button
                    type="button"
                    data-testid="team-archived-toggle"
                    aria-expanded={archivedExpanded}
                    onClick={() => setArchivedExpanded((prev) => !prev)}
                    className="flex min-h-[49px] w-full items-center justify-between gap-2 px-1 text-[14.5px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <span>已归档</span>
                    <span className="inline-flex items-center gap-1.5 text-[13px] tabular-nums text-muted-foreground">
                      <span>{archivedAgents.length} 人</span>
                      {archivedExpanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0" />
                      )}
                    </span>
                  </button>

                  {archivedExpanded && (
                    <section
                      data-testid="team-archived-section"
                      className="mt-3"
                    >
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                        {archivedAgents.map((agent) => renderAgentCard(agent, true))}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right-hand Agent Detail Drawer (Lane 3) */}
      <AgentDetailDrawer
        agent={selectedDetailAgent}
        open={Boolean(selectedDetailAgent)}
        onClose={() => {
          setDetailAgentKey(null);
          const wasExternal = openedViaExternalNavRef.current;
          const returnTo = externalReturnToRef.current;
          openedViaExternalNavRef.current = false;
          externalReturnToRef.current = null;
          if (wasExternal || returnTo) {
            window.dispatchEvent(
              new CustomEvent('friday:workbench-detail-return', {
                detail: returnTo ? { returnTo } : {},
              }),
            );
          }
        }}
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
