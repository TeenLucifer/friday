import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchiveRestore,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  MessageCircle,
  Pencil,
  Terminal,
} from 'lucide-react';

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
import { formatPlatformBadge, isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import { PixelDinoMark, PixelFolderIcon, PixelPlusIcon } from '@/shared/ui';

export type SidebarAgentsPanelProps = {
  searchFilter?: string;
  /** Incrementing nonce triggered by the desktop drawer header "+ 新建人员" button. */
  createAgentRequestNonce?: number;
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

type DepartmentGroup = {
  nodeId: string;
  label: string;
  isRemote: boolean;
  totalCount: number;
  roleGroups: Array<[string, AgentRecord[]]>;
};

/** Drawer panel for the FRIDAY 2.0 "团队" Activity Rail tab: machine-department first, then fixed role groups with compact single-line agent rows. */
function SidebarAgentsPanel({
  searchFilter = '',
  createAgentRequestNonce = 0,
}: SidebarAgentsPanelProps) {
  const agentsCtx = useAgentsOptional();
  const groupChat = useGroupChatOptional();
  const busySessionIds = useBusySessionIdSetOptional();
  const { nodes } = useNodes();
  const { availableRepos, openRepoDrawer, setFocusedTask, workspaceActions } = useTasks();

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [detailAgentKey, setDetailAgentKey] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [evolvingTarget, setEvolvingTarget] = useState<{
    agent: AgentRecord;
    evolutions: PokemonEvolutionEdge[];
  } | null>(null);
  const [collapsedDepts, setCollapsedDepts] = useState<Record<string, boolean>>({});
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [restoringAgentId, setRestoringAgentId] = useState<string | null>(null);

  const prevCreateNonceRef = useRef(createAgentRequestNonce);

  useEffect(() => {
    if (createAgentRequestNonce > prevCreateNonceRef.current) {
      setCreateModalOpen(true);
    }
    prevCreateNonceRef.current = createAgentRequestNonce;
  }, [createAgentRequestNonce]);

  const availableRepoNames = useMemo(
    () => new Set(availableRepos.map((repo) => repo.name)),
    [availableRepos],
  );

  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [normalizeNodeId(node.id), node])),
    [nodes],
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
    const nodeInfo = nodesById.get(normalizeNodeId(agent.nodeId));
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

    const byNode = new Map<string, AgentRecord[]>();
    for (const agent of activeAgents) {
      const nid = normalizeNodeId(agent.nodeId);
      const bucket = byNode.get(nid) ?? [];
      bucket.push(agent);
      byNode.set(nid, bucket);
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
      const isRemote = isRemoteNodeId(nodeId);
      const nodeInfo = nodesById.get(nodeId);
      const label =
        nodeInfo?.displayName?.trim()
        || nodeAgents.find((a) => a.nodeName?.trim())?.nodeName?.trim()
        || (isRemote ? nodeId : '本机部门 · Mac');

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
        totalCount: nodeAgents.length,
        roleGroups,
      };
    });

    departments.sort((a, b) => {
      if (a.nodeId === LOCAL_NODE_ID && b.nodeId !== LOCAL_NODE_ID) return -1;
      if (a.nodeId !== LOCAL_NODE_ID && b.nodeId === LOCAL_NODE_ID) return 1;
      if (!a.isRemote && b.isRemote) return -1;
      if (a.isRemote && !b.isRemote) return 1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });

    return departments;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsCtx?.agents, busySessionIds, nodesById, normalizedQuery, templateSortOrderByRole]);

  const archivedAgents = useMemo(
    () =>
      (agentsCtx?.agents ?? [])
        .filter((agent) => agent.status === 'archived' && matchesQuery(agent))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentsCtx?.agents, nodesById, normalizedQuery],
  );

  const toggleDeptCollapse = (nodeId: string) => {
    setCollapsedDepts((prev) => ({
      ...prev,
      [nodeId]: !prev[nodeId],
    }));
  };

  const handleOpenAgentTerminal = (agent: AgentRecord) => {
    const normalizedNode = normalizeNodeId(agent.nodeId);
    const activeProject = (agent.projects ?? []).find((proj) => proj.projectStatus !== 'archived')
      ?? agent.projects?.[0];
    const targetCwd = agent.launchCwd || agent.workspaceDir;
    const inferredRepo = inferRepoNameFromCwd(targetCwd, availableRepoNames);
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
    const normalizedNode = normalizeNodeId(agent.nodeId);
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

  const getAgentKey = (agent: AgentRecord): string => `${normalizeNodeId(agent.nodeId)}:${agent.id}`;

  const selectedDetailAgent = useMemo(() => {
    if (!detailAgentKey) return null;
    return (agentsCtx?.agents ?? []).find((agent) => getAgentKey(agent) === detailAgentKey) ?? null;
  }, [agentsCtx?.agents, detailAgentKey]);

  const handleOpenAgentFile = (agent: AgentRecord, filename: AgentDocumentFilename) => {
    const baseDir = agent.workspaceDir || agent.launchCwd;
    if (!baseDir) return;
    const filePath = joinAgentPath(baseDir, filename);
    const normalizedNode = normalizeNodeId(agent.nodeId);
    workspaceActions.openTaskFile(filePath, normalizedNode);
  };

  const handleSelectProject = (projectId: string, projectNodeId: string) => {
    setFocusedTask(projectId, normalizeNodeId(projectNodeId));
    workspaceActions.openKanban();
  };

  const handleOpenAgentWorkspace = (agent: AgentRecord) => {
    const dirPath = agent.workspaceDir || agent.launchCwd;
    if (!dirPath) return;
    const normalizedNode = normalizeNodeId(agent.nodeId);
    openRepoDrawer({
      name: `${agent.name} 工作空间`,
      path: dirPath,
      ...(isRemoteNodeId(normalizedNode) ? { nodeId: normalizedNode } : {}),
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

  const isLoading = agentsCtx?.isLoading ?? false;
  const isArchivedSectionOpen = archivedExpanded || (normalizedQuery.length > 0 && archivedAgents.length > 0);

  return (
    <div data-testid="sidebar-agents-panel" className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-2">
        {isLoading && departmentGroups.length === 0 && archivedAgents.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">正在加载团队成员…</p>
        ) : departmentGroups.length === 0 && archivedAgents.length === 0 ? (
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
              const isExpanded = normalizedQuery.length > 0 || !collapsedDepts[dept.nodeId];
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
                          dept.isRemote
                            ? 'border-amber-500/45 bg-amber-500/12 text-amber-600 dark:text-amber-300'
                            : 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                        }`}
                      >
                        {formatPlatformBadge(
                          nodes.find((n) => normalizeNodeId(n.id) === dept.nodeId)?.platform,
                          dept.isRemote,
                        )}
                      </span>
                      <span className="truncate text-[11px] font-semibold text-foreground/90">
                        {dept.label}
                      </span>
                    </div>
                    <span className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/75">
                      {dept.totalCount}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="space-y-2.5 pl-1">
                      {dept.roleGroups.map(([roleName, roleAgents]) => (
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
                              const liveStatus = resolveAgentLiveStatus(agent, busySessionIds);
                              const progression = resolveAgentProgression(agent);
                              const canEvolve = progression.availableEvolutions.length > 0;
                              const activeProjects = (agent.projects ?? []).filter(
                                (proj) => proj.projectStatus !== 'archived',
                              );
                              const activeProjectsSummary = activeProjects.length > 0
                                ? ` · 项目：${activeProjects.map((proj) => `${proj.projectTitle}${proj.memberRole === 'pm' ? ' (PM)' : ''}`).join('、')}`
                                : '';

                              return (
                                <div
                                  key={`${normalizeNodeId(agent.nodeId)}:${agent.id}`}
                                  data-testid={`agent-row-${agent.id}`}
                                  data-agent-status={liveStatus}
                                  className="group relative flex items-center gap-1.5 rounded-lg px-2 py-1 transition-colors hover:bg-accent/60"
                                >
                                  <button
                                    type="button"
                                    data-testid={`agent-row-open-${agent.id}`}
                                    title={`查看「${agent.name}」详情 (${agent.launchCwd || agent.workspaceDir})${activeProjectsSummary}`}
                                    onClick={() => setDetailAgentKey(getAgentKey(agent))}
                                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                  >
                                    <PokemonAvatar
                                      spec={spec}
                                      label={agent.name}
                                      size="sm"
                                      status={liveStatus}
                                    />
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

                                  {/* Hover quick actions: Terminal, DM, AGENTS.md, memory.md, workspace folder, edit */}
                                  <div
                                    data-testid={`agent-row-actions-${agent.id}`}
                                    className="absolute right-1.5 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded-md border border-border/60 bg-card/95 p-0.5 shadow-sm group-focus-within:flex group-hover:flex"
                                  >
                                    <button
                                      type="button"
                                      data-testid={`agent-action-terminal-${agent.id}`}
                                      aria-label={`打开「${agent.name}」的终端`}
                                      title={`打开「${agent.name}」的终端`}
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleOpenAgentTerminal(agent);
                                      }}
                                      className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                                    >
                                      <Terminal className="h-3 w-3" />
                                    </button>
                                    {groupChat && (
                                      <button
                                        type="button"
                                        data-testid={`agent-action-dm-${agent.id}`}
                                        aria-label={`与「${agent.name}」单聊`}
                                        title="发起单聊"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          handleOpenAgentDm(agent);
                                        }}
                                        className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                                      >
                                        <MessageCircle className="h-3 w-3" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      data-testid={`agent-action-agents-md-${agent.id}`}
                                      aria-label={`打开「${agent.name}」的 AGENTS.md`}
                                      title="打开个人 AGENTS.md"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleOpenAgentFile(agent, 'AGENTS.md');
                                      }}
                                      className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                    >
                                      <FileText className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      data-testid={`agent-action-memory-md-${agent.id}`}
                                      aria-label={`打开「${agent.name}」的 memory.md`}
                                      title="打开个人 memory.md"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleOpenAgentFile(agent, 'memory.md');
                                      }}
                                      className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                    >
                                      <BookOpen className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      data-testid={`agent-action-workspace-${agent.id}`}
                                      aria-label={`打开「${agent.name}」的工作空间文件夹`}
                                      title="打开个人工作空间文件夹"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleOpenAgentWorkspace(agent);
                                      }}
                                      className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                    >
                                      <PixelFolderIcon className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      data-testid={`agent-action-edit-${agent.id}`}
                                      aria-label={`编辑「${agent.name}」`}
                                      title="编辑人员"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        setEditingAgent(agent);
                                      }}
                                      className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}

            {archivedAgents.length > 0 && (
              <section data-testid="agents-archived-section" className="border-t border-border/50 pt-2">
                <button
                  type="button"
                  data-testid="agents-archived-toggle"
                  aria-expanded={isArchivedSectionOpen}
                  onClick={() => setArchivedExpanded((prev) => !prev)}
                  className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {isArchivedSectionOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span>已归档人员 ({archivedAgents.length})</span>
                </button>

                {isArchivedSectionOpen && (
                  <div className="mt-1 space-y-0.5">
                    {archivedAgents.map((agent) => {
                      const spec = resolveAgentPokemonSpec(agent);
                      const isRemote = isRemoteNodeId(agent.nodeId);
                      return (
                        <div
                          key={`${normalizeNodeId(agent.nodeId)}:${agent.id}`}
                          data-testid={`agent-archived-row-${agent.id}`}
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
                                {isRemote && (
                                  <span className="font-pixel shrink-0 rounded-[2px] border border-border/60 bg-muted/65 px-1 text-[8px]">
                                    {formatPlatformBadge(
                                      nodes.find((n) => normalizeNodeId(n.id) === normalizeNodeId(agent.nodeId))?.platform,
                                      isRemote,
                                    )}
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
                            title="恢复为活跃人员"
                            disabled={restoringAgentId === agent.id}
                            onClick={() => void handleRestoreArchivedAgent(agent)}
                            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 text-[10px] font-medium text-foreground transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/10 hover:text-emerald-600 disabled:opacity-50 dark:hover:text-emerald-400"
                          >
                            <ArchiveRestore className="h-3 w-3" />
                            <span>恢复</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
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
    </div>
  );
}

export default memo(SidebarAgentsPanel);
