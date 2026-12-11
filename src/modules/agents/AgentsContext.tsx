import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useAuth } from '@/modules/auth';
import { useNodes } from '@/modules/nodes';
import { api, publishAgentsSnapshot, readApiJson } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
  toTargetNodePerspective,
} from '@/shared/nodeRouting';
import { IS_PLATFORM } from '@/shared/utils';
import {
  getProjectMemberKey,
  type AddProjectMemberInput,
  type AgentRecord,
  type AgentTemplateRecord,
  type AgentTemplatesResponse,
  type CloseTaskResult,
  type CreateAgentInput,
  type EvolveAgentResult,
  type PokemonEvolutionEdge,
  type ProjectMemberRecord,
  type TaskCloseMode,
  type UpdateAgentInput,
} from '@/modules/agents/types';
import {
  normalizeRemoteAgentRecord,
  normalizeRemoteProjectMemberRecord,
} from '@/modules/agents/utils/agentTemplatesApi';

type AgentsListResponse = {
  agents?: AgentRecord[];
};

type AgentSingleResponse = {
  agent?: AgentRecord;
};

type ProjectMembersResponse = {
  members?: ProjectMemberRecord[];
};

type ProjectMemberSingleResponse = {
  member?: ProjectMemberRecord;
  members?: ProjectMemberRecord[];
};

type AgentProgressionUpdatedEventDetail = {
  type?: 'agent.progression_updated';
  nodeId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  expTokens?: number;
  exp?: number;
  level?: number;
  currentLevelExp?: number;
  nextLevelExp?: number;
  levelProgressPct?: number;
  isMaxLevel?: boolean;
  everstone?: boolean;
  availableEvolutions?: PokemonEvolutionEdge[];
  leveledUp?: boolean;
  evolutionUnlocked?: boolean;
};

export type AgentsContextValue = {
  agents: AgentRecord[];
  isLoading: boolean;
  error: string | null;
  globalTemplate: AgentTemplateRecord | null;
  roleTemplates: AgentTemplateRecord[];
  isLoadingTemplates: boolean;
  refreshTemplates: () => Promise<AgentTemplatesResponse | null>;
  membersByProjectKey: Record<string, ProjectMemberRecord[]>;
  getProjectMembers: (projectId: string, projectNodeId?: string | null) => ProjectMemberRecord[];
  refreshAgents: () => Promise<AgentRecord[]>;
  createAgent: (input: CreateAgentInput, nodeId?: string) => Promise<AgentRecord>;
  updateAgent: (agentId: string, patch: UpdateAgentInput, nodeId?: string) => Promise<AgentRecord>;
  resetAgentSession: (agentId: string, nodeId?: string) => Promise<AgentRecord>;
  deleteAgent: (agentId: string, nodeId?: string) => Promise<void>;
  toggleEverstone: (agentId: string, everstone: boolean, nodeId?: string) => Promise<AgentRecord>;
  evolveAgent: (
    agentId: string,
    targetPokemonId?: number,
    nodeId?: string,
  ) => Promise<EvolveAgentResult>;
  renameRoleGroup: (oldRole: string, newRole: string) => Promise<void>;
  refreshProjectMembers: (projectId: string, projectNodeId?: string) => Promise<ProjectMemberRecord[]>;
  addProjectMember: (
    projectId: string,
    input: AddProjectMemberInput,
    projectNodeId?: string,
  ) => Promise<ProjectMemberRecord[]>;
  removeProjectMember: (
    projectId: string,
    agentId: string,
    projectNodeId?: string,
  ) => Promise<ProjectMemberRecord[]>;
  closeTask: (
    projectId: string,
    mode: TaskCloseMode,
    projectNodeId?: string,
  ) => Promise<CloseTaskResult>;
};

const EMPTY_MEMBERS: ProjectMemberRecord[] = [];
const AgentsContext = createContext<AgentsContextValue | null>(null);

function deriveMembersMapFromAgents(agents: AgentRecord[]): Record<string, ProjectMemberRecord[]> {
  const grouped: Record<string, ProjectMemberRecord[]> = {};
  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    for (const proj of agent.projects ?? []) {
      const key = getProjectMemberKey(proj.projectId, proj.projectNodeId);
      const list = grouped[key] ?? [];
      if (list.some((item) => item.agentId === agent.id && normalizeNodeId(item.agentNodeId) === normalizeNodeId(agent.nodeId))) {
        continue;
      }
      list.push({
        projectNodeId: normalizeNodeId(proj.projectNodeId),
        projectId: proj.projectId,
        agentId: agent.id,
        agentNodeId: normalizeNodeId(agent.nodeId),
        memberRole: proj.memberRole,
        joinedAt: proj.joinedAt,
        unboundAt: null,
        agent: {
          id: agent.id,
          nodeId: normalizeNodeId(agent.nodeId),
          name: agent.name,
          role: agent.role,
          provider: agent.provider,
          sessionId: agent.sessionId,
          avatarPokemonId: agent.avatarPokemonId,
          workspaceDir: agent.workspaceDir,
          launchCwd: agent.launchCwd,
          status: agent.status,
          alive: agent.alive,
          busy: agent.busy,
        },
      });
      grouped[key] = list;
    }
  }
  for (const list of Object.values(grouped)) {
    list.sort((a, b) => {
      if (a.memberRole === 'pm' && b.memberRole !== 'pm') return -1;
      if (a.memberRole !== 'pm' && b.memberRole === 'pm') return 1;
      return (a.agent?.name ?? a.agentId).localeCompare(b.agent?.name ?? b.agentId);
    });
  }
  return grouped;
}

function hydrateMemberWithLiveAgent(
  member: ProjectMemberRecord,
  agentsByKey: Map<string, AgentRecord>,
): ProjectMemberRecord {
  const liveAgent = agentsByKey.get(`${normalizeNodeId(member.agentNodeId)}:${member.agentId}`);
  if (!liveAgent) return member;
  return {
    ...member,
    agent: {
      id: liveAgent.id,
      nodeId: normalizeNodeId(liveAgent.nodeId),
      name: liveAgent.name,
      role: liveAgent.role,
      provider: liveAgent.provider,
      sessionId: liveAgent.sessionId,
      avatarPokemonId: liveAgent.avatarPokemonId,
      workspaceDir: liveAgent.workspaceDir,
      launchCwd: liveAgent.launchCwd,
      status: liveAgent.status,
      alive: liveAgent.alive,
      busy: liveAgent.busy,
    },
  };
}

/** Mounted by ProjectWorkspaceRoute to manage FRIDAY 2.0 persistent team Agents and bidirectional project memberships. */
export function AgentsProvider({ children }: { children: ReactNode }) {
  const { isLoading: isAuthLoading, user } = useAuth();
  const hasAuthenticatedUser = Boolean(user);
  const busySessionIds = useBusySessionIdSetOptional();
  const nodesContext = useNodes();
  const isNodesLoading = Boolean(nodesContext?.isLoading);
  const onlineNodeIds = useMemo(() => {
    const source = Array.isArray(nodesContext?.onlineNodes)
      ? nodesContext.onlineNodes
      : Array.isArray(nodesContext?.nodes)
        ? nodesContext.nodes.filter((node) => Boolean(node.isLocal || normalizeNodeId(node.id) === LOCAL_NODE_ID || node.status === 'online'))
        : [];
    return Array.from(new Set(source.map((node) => normalizeNodeId(node.id)))).sort();
  }, [nodesContext?.nodes, nodesContext?.onlineNodes]);
  const onlineNodeKey = onlineNodeIds.join('|');

  const [rawAgents, setRawAgents] = useState<AgentRecord[]>([]);
  const [hasCompletedInitialAgentsLoad, setHasCompletedInitialAgentsLoad] = useState(false);
  const prevOnlineNodeKeyRef = useRef<string | null>(null);
  const didCheckInitialMissingRemoteRef = useRef(false);
  const rawAgentsRef = useRef<AgentRecord[]>([]);
  useEffect(() => {
    rawAgentsRef.current = rawAgents;
  }, [rawAgents]);
  const [globalTemplate, setGlobalTemplate] = useState<AgentTemplateRecord | null>(null);
  const [roleTemplates, setRoleTemplates] = useState<AgentTemplateRecord[]>([]);
  const [isLoadingTemplates, setIsLoadingTemplates] = useState(false);
  const [explicitMembersByKey, setExplicitMembersByKey] = useState<Record<string, ProjectMemberRecord[]>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshAgents = useCallback(async (): Promise<AgentRecord[]> => {
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.agents.list({ scope: 'all', includeArchived: true });
      // Graceful tolerance while backend Phase 1 has not restarted yet (404/501/HTML fallback).
      if (response.status === 404 || response.status === 501) {
        if (mountedRef.current) {
          setRawAgents([]);
        }
        return [];
      }
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) {
        if (mountedRef.current) {
          setRawAgents([]);
        }
        return [];
      }
      const payload = await readApiJson<AgentsListResponse>(response);
      const list = Array.isArray(payload.agents) ? payload.agents : [];
      publishAgentsSnapshot(list);
      if (mountedRef.current) {
        rawAgentsRef.current = list;
        setRawAgents(list);
      }
      return list;
    } catch (err) {
      // Non-fatal fallback: keep empty/previous state cleanly while surfacing the error message.
      if (mountedRef.current) {
        setError(err instanceof Error && err.message ? err.message : '加载团队成员失败');
      }
      return [];
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
        setHasCompletedInitialAgentsLoad(true);
      }
    }
  }, []);

  const refreshTemplates = useCallback(async (): Promise<AgentTemplatesResponse | null> => {
    setIsLoadingTemplates(true);
    try {
      const response = await api.agents.listTemplates();
      if (response.status === 404 || response.status === 501) {
        if (mountedRef.current) {
          setGlobalTemplate(null);
          setRoleTemplates([]);
        }
        return null;
      }
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) {
        if (mountedRef.current) {
          setGlobalTemplate(null);
          setRoleTemplates([]);
        }
        return null;
      }
      const payload = await readApiJson<Partial<AgentTemplatesResponse>>(response);
      const nextGlobal = payload.globalTemplate ?? null;
      const nextRoles = Array.isArray(payload.roleTemplates)
        ? [...payload.roleTemplates].sort((a, b) => {
            if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
            return a.roleName.localeCompare(b.roleName, 'zh-CN');
          })
        : [];
      if (mountedRef.current) {
        setGlobalTemplate(nextGlobal);
        setRoleTemplates(nextRoles);
      }
      return nextGlobal
        ? { globalTemplate: nextGlobal, roleTemplates: nextRoles }
        : null;
    } catch {
      return null;
    } finally {
      if (mountedRef.current) {
        setIsLoadingTemplates(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    void refreshAgents();
    void refreshTemplates();
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgents, refreshTemplates]);

  // Re-fetch agents automatically whenever remote nodes come online/offline or finish initial discovery with missing remote rosters.
  useEffect(() => {
    if (isNodesLoading) return;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;

    if (prevOnlineNodeKeyRef.current === null) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      if (hasCompletedInitialAgentsLoad && !didCheckInitialMissingRemoteRef.current) {
        didCheckInitialMissingRemoteRef.current = true;
        const missingRemote = onlineNodeIds.some(
          (nodeId) =>
            nodeId !== LOCAL_NODE_ID
            && !rawAgentsRef.current.some((agent) => normalizeNodeId(agent.nodeId) === nodeId),
        );
        if (missingRemote) {
          void refreshAgents();
        }
      }
      return;
    }

    if (prevOnlineNodeKeyRef.current !== onlineNodeKey) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      didCheckInitialMissingRemoteRef.current = true;
      void refreshAgents();
      return;
    }

    if (hasCompletedInitialAgentsLoad && !didCheckInitialMissingRemoteRef.current) {
      didCheckInitialMissingRemoteRef.current = true;
      const missingRemote = onlineNodeIds.some(
        (nodeId) =>
          nodeId !== LOCAL_NODE_ID
          && !rawAgentsRef.current.some((agent) => normalizeNodeId(agent.nodeId) === nodeId),
      );
      if (missingRemote) {
        void refreshAgents();
      }
    }
  }, [
    hasAuthenticatedUser,
    hasCompletedInitialAgentsLoad,
    isAuthLoading,
    isNodesLoading,
    onlineNodeIds,
    onlineNodeKey,
    refreshAgents,
  ]);

  // Auto-refresh team roster when WorkspaceMain binds a newly booted CLI sessionId onto an agent.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleAgentsChanged = () => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      void refreshAgents();
    };
    const handleTemplatesChanged = () => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      void refreshTemplates();
      void refreshAgents();
    };
    const handleProgressionUpdated = (event: Event) => {
      const detail = (event as CustomEvent<AgentProgressionUpdatedEventDetail>).detail;
      const targetAgentId = typeof detail?.agentId === 'string' ? detail.agentId.trim() : '';
      if (!targetAgentId) return;
      const targetNodeId = normalizeNodeId(detail.nodeId);

      const idx = rawAgentsRef.current.findIndex(
        (agent) => normalizeNodeId(agent.nodeId) === targetNodeId && agent.id === targetAgentId,
      );
      if (idx < 0) {
        if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
        void refreshAgents();
        return;
      }

      const existing = rawAgentsRef.current[idx];
      const patched: AgentRecord = {
        ...existing,
        ...(detail.sessionId !== undefined ? { sessionId: detail.sessionId } : {}),
        ...(detail.avatarPokemonId !== undefined ? { avatarPokemonId: detail.avatarPokemonId } : {}),
        ...(typeof detail.expTokens === 'number' ? { expTokens: detail.expTokens } : {}),
        ...(typeof detail.exp === 'number' ? { exp: detail.exp } : {}),
        ...(typeof detail.level === 'number' ? { level: detail.level } : {}),
        ...(typeof detail.currentLevelExp === 'number' ? { currentLevelExp: detail.currentLevelExp } : {}),
        ...(typeof detail.nextLevelExp === 'number' ? { nextLevelExp: detail.nextLevelExp } : {}),
        ...(typeof detail.levelProgressPct === 'number' ? { levelProgressPct: detail.levelProgressPct } : {}),
        ...(typeof detail.isMaxLevel === 'boolean' ? { isMaxLevel: detail.isMaxLevel } : {}),
        ...(typeof detail.everstone === 'boolean' ? { everstone: detail.everstone } : {}),
        ...(Array.isArray(detail.availableEvolutions)
          ? { availableEvolutions: detail.availableEvolutions }
          : {}),
      };
      const next = [...rawAgentsRef.current];
      next[idx] = patched;
      rawAgentsRef.current = next;
      setRawAgents(next);
      publishAgentsSnapshot(next);
    };
    window.addEventListener('friday:agents-changed', handleAgentsChanged);
    window.addEventListener('friday:agents-updated', handleAgentsChanged);
    window.addEventListener('friday:agent-templates-changed', handleTemplatesChanged);
    window.addEventListener('friday:agent-progression-updated', handleProgressionUpdated);
    return () => {
      window.removeEventListener('friday:agents-changed', handleAgentsChanged);
      window.removeEventListener('friday:agents-updated', handleAgentsChanged);
      window.removeEventListener('friday:agent-templates-changed', handleTemplatesChanged);
      window.removeEventListener('friday:agent-progression-updated', handleProgressionUpdated);
    };
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgents, refreshTemplates]);

  const offlineRemoteNodeIds = useMemo(() => {
    const set = new Set<string>();
    for (const node of nodesContext?.nodes ?? []) {
      const nid = normalizeNodeId(node.id);
      if (isRemoteNodeId(nid) && !node.isLocal && node.status !== 'online') {
        set.add(nid);
      }
    }
    return set;
  }, [nodesContext?.nodes]);

  const onlineAgents = useMemo<AgentRecord[]>(() => {
    if (offlineRemoteNodeIds.size === 0 || rawAgents.length === 0) {
      return rawAgents;
    }
    return rawAgents.filter((agent) => !offlineRemoteNodeIds.has(normalizeNodeId(agent.nodeId)));
  }, [offlineRemoteNodeIds, rawAgents]);

  // Overlay live local busySessionIds onto local agents in 0ms for instant avatar presence feedback.
  const agents = useMemo<AgentRecord[]>(() => {
    if (!busySessionIds || busySessionIds.size === 0 || onlineAgents.length === 0) {
      return onlineAgents;
    }
    let changed = false;
    const next = onlineAgents.map((agent) => {
      if (!isRemoteNodeId(agent.nodeId) && agent.sessionId && busySessionIds.has(agent.sessionId)) {
        if (agent.alive && agent.busy && agent.ptyState === 'running') {
          return agent;
        }
        changed = true;
        return { ...agent, alive: true, busy: true, ptyState: 'running' as const };
      }
      return agent;
    });
    return changed ? next : onlineAgents;
  }, [busySessionIds, onlineAgents]);

  const membersByProjectKey = useMemo<Record<string, ProjectMemberRecord[]>>(() => {
    const derived = deriveMembersMapFromAgents(agents);
    const explicitEntries = Object.entries(explicitMembersByKey);
    if (explicitEntries.length === 0) return derived;

    const agentsByKey = new Map<string, AgentRecord>(
      agents.map((agent) => [`${normalizeNodeId(agent.nodeId)}:${agent.id}`, agent]),
    );
    const merged: Record<string, ProjectMemberRecord[]> = { ...derived };
    for (const [key, list] of explicitEntries) {
      merged[key] = list
        .filter((item) => !item.unboundAt)
        .map((item) => hydrateMemberWithLiveAgent(item, agentsByKey))
        .sort((a, b) => {
          if (a.memberRole === 'pm' && b.memberRole !== 'pm') return -1;
          if (a.memberRole !== 'pm' && b.memberRole === 'pm') return 1;
          return (a.agent?.name ?? a.agentId).localeCompare(b.agent?.name ?? b.agentId);
        });
    }
    return merged;
  }, [agents, explicitMembersByKey]);

  const getProjectMembers = useCallback(
    (projectId: string, projectNodeId?: string | null): ProjectMemberRecord[] => {
      const key = getProjectMemberKey(projectId, projectNodeId);
      return membersByProjectKey[key] ?? EMPTY_MEMBERS;
    },
    [membersByProjectKey],
  );

  const createAgent = useCallback(
    async (input: CreateAgentInput, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const outboundInitialProjects = input.initialProjects?.map((proj) => ({
        ...proj,
        projectNodeId: toTargetNodePerspective(proj.projectNodeId ?? LOCAL_NODE_ID, targetNode),
      }));
      const outboundInput = outboundInitialProjects
        ? { ...input, initialProjects: outboundInitialProjects }
        : input;
      const response = await api.agents.create(
        outboundInput as Parameters<typeof api.agents.create>[0],
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const created = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && created?.id) {
        setRawAgents((prev) => {
          const exists = prev.some(
            (item) => item.id === created.id && normalizeNodeId(item.nodeId) === normalizeNodeId(created.nodeId),
          );
          if (exists) {
            return prev.map((item) =>
              item.id === created.id && normalizeNodeId(item.nodeId) === normalizeNodeId(created.nodeId)
                ? { ...item, ...created, nodeId: targetNode, nodeName: created.nodeName || item.nodeName }
                : item,
            );
          }
          return [...prev, created];
        });
        // Clear explicit overrides on initially bound projects so derived projects reflect the new member immediately.
        if (input.initialProjects && input.initialProjects.length > 0) {
          setExplicitMembersByKey((prev) => {
            const next = { ...prev };
            for (const proj of input.initialProjects ?? []) {
              delete next[getProjectMemberKey(proj.projectId, proj.projectNodeId ?? targetNode)];
            }
            return next;
          });
        }
      }
      void refreshAgents();
      void refreshTemplates();
      return created;
    },
    [refreshAgents, refreshTemplates],
  );

  const updateAgent = useCallback(
    async (agentId: string, patch: UpdateAgentInput, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const response = await api.agents.update(
        agentId,
        patch as Parameters<typeof api.agents.update>[1],
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizeNodeId(item.nodeId) === normalizeNodeId(updated.nodeId)
              ? { ...item, ...updated, nodeId: targetNode, nodeName: updated.nodeName || item.nodeName }
              : item,
          );
          publishAgentsSnapshot(next);
          return next;
        });
      }
      return updated;
    },
    [],
  );

  const resetAgentSession = useCallback(
    async (agentId: string, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const response = await api.agents.resetSession(
        agentId,
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizeNodeId(item.nodeId) === normalizeNodeId(updated.nodeId)
              ? {
                  ...item,
                  ...updated,
                  sessionId: updated.sessionId ?? null,
                  alive: false,
                  busy: false,
                  nodeId: targetNode,
                  nodeName: updated.nodeName || item.nodeName,
                }
              : item,
          );
          publishAgentsSnapshot(next);
          return next;
        });
      }
      await refreshAgents();
      return updated;
    },
    [refreshAgents],
  );

  const deleteAgent = useCallback(
    async (agentId: string, nodeId?: string): Promise<void> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const response = await api.agents.delete(
        agentId,
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      await readApiJson<{ ok?: boolean; agentId?: string }>(response);
      if (mountedRef.current) {
        setRawAgents((prev) => {
          const next = prev.filter(
            (item) => !(item.id === agentId && normalizeNodeId(item.nodeId) === targetNode),
          );
          publishAgentsSnapshot(next);
          return next;
        });
      }
      await refreshAgents();
    },
    [refreshAgents],
  );

  const toggleEverstone = useCallback(
    async (agentId: string, everstone: boolean, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const response = await api.agents.update(
        agentId,
        { everstone },
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizeNodeId(item.nodeId) === normalizeNodeId(updated.nodeId)
              ? { ...item, ...updated, nodeId: targetNode, nodeName: updated.nodeName || item.nodeName }
              : item,
          );
          publishAgentsSnapshot(next);
          return next;
        });
      }
      return updated;
    },
    [],
  );

  const evolveAgent = useCallback(
    async (
      agentId: string,
      targetPokemonId?: number,
      nodeId?: string,
    ): Promise<EvolveAgentResult> => {
      const targetNode = normalizeNodeId(nodeId ?? LOCAL_NODE_ID);
      const response = await api.agents.evolve(
        agentId,
        typeof targetPokemonId === 'number' ? { targetPokemonId } : {},
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const rawResult = await readApiJson<EvolveAgentResult>(response);
      const normalizedAgent = rawResult?.agent
        ? normalizeRemoteAgentRecord(rawResult.agent, targetNode)
        : rawResult?.agent;
      const result: EvolveAgentResult = normalizedAgent
        ? { ...rawResult, agent: normalizedAgent }
        : rawResult;
      if (mountedRef.current && result?.agent?.id) {
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === result.agent.id
            && normalizeNodeId(item.nodeId) === normalizeNodeId(result.agent.nodeId)
              ? {
                  ...item,
                  ...result.agent,
                  nodeId: targetNode,
                  nodeName: result.agent.nodeName || item.nodeName,
                }
              : item,
          );
          publishAgentsSnapshot(next);
          return next;
        });
      }
      if (typeof window !== 'undefined') {
        // Dispatching `friday:agents-changed` notifies both GroupChatContext and this provider's listener once.
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: { agentId, nodeId: targetNode },
          }),
        );
      } else {
        void refreshAgents();
      }
      return result;
    },
    [refreshAgents],
  );

  const membersByProjectKeyRef = useRef<Record<string, ProjectMemberRecord[]>>(membersByProjectKey);

  useEffect(() => {
    membersByProjectKeyRef.current = membersByProjectKey;
  }, [membersByProjectKey]);

  const renameRoleGroup = useCallback(
    async (oldRole: string, newRole: string): Promise<void> => {
      const trimmedOld = oldRole.trim();
      const trimmedNew = newRole.trim();
      if (!trimmedOld || !trimmedNew || trimmedOld === trimmedNew) return;
      const targets = rawAgentsRef.current.filter(
        (agent) => (agent.role.trim() || '其他') === trimmedOld,
      );
      if (targets.length === 0) return;

      await Promise.allSettled(
        targets.map((agent) => {
          const targetNode = normalizeNodeId(agent.nodeId);
          return api.agents.update(
            agent.id,
            { role: trimmedNew },
            targetNode === LOCAL_NODE_ID ? undefined : targetNode,
          );
        }),
      );
      if (mountedRef.current) {
        setRawAgents((prev) =>
          prev.map((agent) =>
            (agent.role.trim() || '其他') === trimmedOld
              ? { ...agent, role: trimmedNew }
              : agent,
          ),
        );
      }
      await refreshAgents();
      void refreshTemplates();
    },
    [refreshAgents, refreshTemplates],
  );

  const refreshProjectMembers = useCallback(
    async (projectId: string, projectNodeId?: string): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizeNodeId(projectNodeId ?? LOCAL_NODE_ID);
      const key = getProjectMemberKey(projectId, targetNode);
      try {
        const response = await api.tasks.listMembers(
          projectId,
          targetNode === LOCAL_NODE_ID ? undefined : targetNode,
        );
        if (response.status === 404 || response.status === 501) {
          return [];
        }
        const payload = await readApiJson<ProjectMembersResponse>(response);
        const list = Array.isArray(payload.members)
          ? payload.members.map((item) => normalizeRemoteProjectMemberRecord(item, targetNode))
          : [];
        if (mountedRef.current) {
          setExplicitMembersByKey((prev) => ({ ...prev, [key]: list }));
        }
        return list;
      } catch {
        return membersByProjectKeyRef.current[key] ?? EMPTY_MEMBERS;
      }
    },
    [],
  );

  const addProjectMember = useCallback(
    async (
      projectId: string,
      input: AddProjectMemberInput,
      projectNodeId?: string,
    ): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizeNodeId(projectNodeId ?? LOCAL_NODE_ID);
      const key = getProjectMemberKey(projectId, targetNode);
      const outboundAgentNodeId = input.agentNodeId?.trim()
        ? toTargetNodePerspective(input.agentNodeId, targetNode)
        : undefined;
      const response = await api.tasks.addMember(
        projectId,
        {
          agentId: input.agentId,
          ...(outboundAgentNodeId ? { agentNodeId: outboundAgentNodeId } : {}),
          ...(input.memberRole ? { memberRole: input.memberRole } : {}),
        },
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<ProjectMemberSingleResponse>(response);
      let nextList: ProjectMemberRecord[];
      if (Array.isArray(payload.members)) {
        nextList = payload.members.map((item) => normalizeRemoteProjectMemberRecord(item, targetNode));
      } else {
        const existing = membersByProjectKeyRef.current[key] ?? EMPTY_MEMBERS;
        const added: ProjectMemberRecord = payload.member
          ? normalizeRemoteProjectMemberRecord(payload.member, targetNode)
          : {
              projectNodeId: targetNode,
              projectId,
              agentId: input.agentId,
              agentNodeId: normalizeNodeId(input.agentNodeId ?? targetNode),
              memberRole: input.memberRole ?? 'member',
              joinedAt: new Date().toISOString(),
              unboundAt: null,
            };
        const filtered = existing.filter(
          (item) =>
            !(
              item.agentId === added.agentId
              && normalizeNodeId(item.agentNodeId) === normalizeNodeId(added.agentNodeId)
            ),
        );
        nextList = [...filtered, added];
      }
      if (mountedRef.current) {
        setExplicitMembersByKey((prev) => ({ ...prev, [key]: nextList }));
      }
      void refreshAgents();
      return nextList;
    },
    [refreshAgents],
  );

  const removeProjectMember = useCallback(
    async (
      projectId: string,
      agentId: string,
      projectNodeId?: string,
    ): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizeNodeId(projectNodeId ?? LOCAL_NODE_ID);
      const key = getProjectMemberKey(projectId, targetNode);
      const response = await api.tasks.removeMember(
        projectId,
        agentId,
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const payload = await readApiJson<ProjectMemberSingleResponse>(response);
      const nextList = Array.isArray(payload.members)
        ? payload.members.map((item) => normalizeRemoteProjectMemberRecord(item, targetNode))
        : (membersByProjectKeyRef.current[key] ?? EMPTY_MEMBERS).filter((item) => item.agentId !== agentId);
      if (mountedRef.current) {
        setExplicitMembersByKey((prev) => ({ ...prev, [key]: nextList }));
      }
      void refreshAgents();
      return nextList;
    },
    [refreshAgents],
  );

  const closeTask = useCallback(
    async (
      projectId: string,
      mode: TaskCloseMode,
      projectNodeId?: string,
    ): Promise<CloseTaskResult> => {
      const targetNode = normalizeNodeId(projectNodeId ?? LOCAL_NODE_ID);
      const key = getProjectMemberKey(projectId, targetNode);
      const response = await api.tasks.close(
        projectId,
        { mode },
        targetNode === LOCAL_NODE_ID ? undefined : targetNode,
      );
      const rawResult = await readApiJson<CloseTaskResult>(response);
      const result: CloseTaskResult = {
        ...rawResult,
        unboundMembers: Array.isArray(rawResult.unboundMembers)
          ? rawResult.unboundMembers.map((item) => normalizeRemoteProjectMemberRecord(item, targetNode))
          : [],
        notifyMembers: Array.isArray(rawResult.notifyMembers)
          ? rawResult.notifyMembers.map((item) => normalizeRemoteProjectMemberRecord(item, targetNode))
          : [],
      };
      if (mountedRef.current) {
        setExplicitMembersByKey((prev) => ({ ...prev, [key]: [] }));
      }
      void refreshAgents();
      return result;
    },
    [refreshAgents],
  );

  const value = useMemo<AgentsContextValue>(
    () => ({
      agents,
      isLoading,
      error,
      globalTemplate,
      roleTemplates,
      isLoadingTemplates,
      refreshTemplates,
      membersByProjectKey,
      getProjectMembers,
      refreshAgents,
      createAgent,
      updateAgent,
      resetAgentSession,
      deleteAgent,
      toggleEverstone,
      evolveAgent,
      renameRoleGroup,
      refreshProjectMembers,
      addProjectMember,
      removeProjectMember,
      closeTask,
    }),
    [
      addProjectMember,
      agents,
      closeTask,
      createAgent,
      deleteAgent,
      error,
      evolveAgent,
      getProjectMembers,
      globalTemplate,
      isLoading,
      isLoadingTemplates,
      membersByProjectKey,
      refreshAgents,
      refreshProjectMembers,
      refreshTemplates,
      removeProjectMember,
      renameRoleGroup,
      resetAgentSession,
      roleTemplates,
      toggleEverstone,
      updateAgent,
    ],
  );

  return <AgentsContext.Provider value={value}>{children}</AgentsContext.Provider>;
}

/** Strict hook for components that require an enclosing `AgentsProvider`. */
export function useAgents(): AgentsContextValue {
  const ctx = useContext(AgentsContext);
  if (!ctx) {
    throw new Error('useAgents must be used within an AgentsProvider');
  }
  return ctx;
}

/** Optional hook so isolated unit tests without `AgentsProvider` continue rendering cleanly. */
export function useAgentsOptional(): AgentsContextValue | null {
  return useContext(AgentsContext);
}
