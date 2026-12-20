import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useAuth } from '@/modules/auth';
import { useNodes } from '@/modules/nodes';
import { api, publishAgentsSnapshot, readApiJson } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_NODES_UPDATED_EVENT,
  FRIDAY_SYNC_DELTA_EVENT,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type { SyncDeltaEvent } from '@/shared/types';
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
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
  type TaskCloseMode,
  type UpdateAgentInput,
} from '@/modules/agents/types';
import {
  normalizeRemoteAgentRecord,
  normalizeRemoteProjectMemberRecord,
} from '@/modules/agents/utils/agentTemplatesApi';
import { submitSwitchAgentProvider } from '@/modules/agents/utils/switchProviderApi';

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
  isLoadingTemplates: boolean;
  refreshTemplates: () => Promise<AgentTemplatesResponse | null>;
  membersByProjectKey: Record<string, ProjectMemberRecord[]>;
  getProjectMembers: (projectId: string, projectNodeId?: string | null) => ProjectMemberRecord[];
  refreshAgents: () => Promise<AgentRecord[]>;
  createAgent: (input: CreateAgentInput, nodeId?: string) => Promise<AgentRecord>;
  updateAgent: (agentId: string, patch: UpdateAgentInput, nodeId?: string) => Promise<AgentRecord>;
  resetAgentSession: (agentId: string, nodeId?: string) => Promise<AgentRecord>;
  switchAgentProvider: (
    agentId: string,
    input: SwitchAgentProviderInput,
    nodeId?: string,
  ) => Promise<SwitchAgentProviderResult>;
  deleteAgent: (agentId: string, nodeId?: string) => Promise<void>;
  toggleEverstone: (agentId: string, everstone: boolean, nodeId?: string) => Promise<AgentRecord>;
  evolveAgent: (
    agentId: string,
    targetPokemonId?: number,
    nodeId?: string,
  ) => Promise<EvolveAgentResult>;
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
const BUSY_EXIT_REFRESH_DEBOUNCE_MS = 300;
const STALE_BUSY_SELF_HEAL_DELAY_MS = 2_500;
const AgentsContext = createContext<AgentsContextValue | null>(null);

function deriveMembersMapFromAgents(agents: AgentRecord[]): Record<string, ProjectMemberRecord[]> {
  const grouped: Record<string, ProjectMemberRecord[]> = {};
  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    for (const proj of agent.projects ?? []) {
      const key = getProjectMemberKey(proj.projectId, proj.projectNodeId);
      const list = grouped[key] ?? [];
      if (list.some((item) => item.agentId === agent.id && normalizePeerId(item.agentNodeId) === normalizePeerId(agent.nodeId))) {
        continue;
      }
      list.push({
        projectNodeId: normalizePeerId(proj.projectNodeId),
        projectId: proj.projectId,
        agentId: agent.id,
        agentNodeId: normalizePeerId(agent.nodeId),
        memberRole: proj.memberRole,
        joinedAt: proj.joinedAt,
        unboundAt: null,
        agent: {
          id: agent.id,
          nodeId: normalizePeerId(agent.nodeId),
          name: agent.name,
          isCoordinator: agent.isCoordinator,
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
  const liveAgent = agentsByKey.get(`${normalizePeerId(member.agentNodeId)}:${member.agentId}`);
  if (!liveAgent) return member;
  return {
    ...member,
    agent: {
      id: liveAgent.id,
      nodeId: normalizePeerId(liveAgent.nodeId),
      name: liveAgent.name,
      isCoordinator: liveAgent.isCoordinator,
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

/** Mounted by ProjectWorkspaceRoute to manage FRIDAY v3 local-first team Agents and bidirectional project memberships. */
export function AgentsProvider({ children }: { children: ReactNode }) {
  const { isLoading: isAuthLoading, user } = useAuth();
  const hasAuthenticatedUser = Boolean(user);
  const busySessionIds = useBusySessionIdSetOptional();
  const nodesContext = useNodes();
  const selfPeerId = nodesContext?.selfPeerId ?? '';
  const isNodesLoading = Boolean(nodesContext?.isLoading);
  const onlineNodeIds = useMemo(() => {
    const source = Array.isArray(nodesContext?.onlineNodes)
      ? nodesContext.onlineNodes
      : Array.isArray(nodesContext?.nodes)
        ? nodesContext.nodes.filter((node) => Boolean(node.isLocal || isLocalNode(node.id, selfPeerId) || node.status === 'online'))
        : [];
    return Array.from(new Set(source.map((node) => normalizePeerId(node.id, selfPeerId)).filter(Boolean))).sort();
  }, [nodesContext?.nodes, nodesContext?.onlineNodes, selfPeerId]);
  const onlineNodeKey = onlineNodeIds.join('|');

  const [rawAgents, setRawAgents] = useState<AgentRecord[]>([]);
  const [hasCompletedInitialAgentsLoad, setHasCompletedInitialAgentsLoad] = useState(false);
  const [optimisticIdleSessions, setOptimisticIdleSessions] = useState<Record<string, number>>({});
  const prevBusySessionIdsRef = useRef<Set<string> | null>(null);
  const busyExitRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleBusyHealSignatureRef = useRef<string>('');
  const prevOnlineNodeKeyRef = useRef<string | null>(null);
  const didCheckInitialMissingRemoteRef = useRef(false);
  const rawAgentsRef = useRef<AgentRecord[]>([]);
  const selfPeerIdRef = useRef(selfPeerId);
  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);
  const refreshSeqRef = useRef(0);
  const inFlightRefreshCountRef = useRef(0);
  const pendingAgentPatchesRef = useRef<Map<string, { appliedAtRefreshSeq: number; patch: Partial<AgentRecord> }>>(
    new Map(),
  );
  useEffect(() => {
    rawAgentsRef.current = rawAgents;
  }, [rawAgents]);
  const [globalTemplate, setGlobalTemplate] = useState<AgentTemplateRecord | null>(null);
  const [isLoadingTemplates, setIsLoadingTemplates] = useState(false);
  const [explicitMembersByKey, setExplicitMembersByKey] = useState<Record<string, ProjectMemberRecord[]>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (busyExitRefreshTimerRef.current !== null) {
        clearTimeout(busyExitRefreshTimerRef.current);
        busyExitRefreshTimerRef.current = null;
      }
    };
  }, []);

  const recordPendingAgentPatch = useCallback(
    (nodeId: string, agentId: string, patch: Partial<AgentRecord>) => {
      if (inFlightRefreshCountRef.current <= 0) return;
      const key = `${normalizePeerId(nodeId, selfPeerIdRef.current)}:${agentId}`;
      const existing = pendingAgentPatchesRef.current.get(key);
      pendingAgentPatchesRef.current.set(key, {
        appliedAtRefreshSeq: refreshSeqRef.current,
        patch: existing ? { ...existing.patch, ...patch } : patch,
      });
    },
    [],
  );

  const mergePendingPatchesIntoRoster = useCallback(
    (list: AgentRecord[], seq: number): AgentRecord[] => {
      const pendingMap = pendingAgentPatchesRef.current;
      if (pendingMap.size === 0) return list;
      let hasApplicable = false;
      for (const [key, entry] of pendingMap.entries()) {
        if (entry.appliedAtRefreshSeq < seq) {
          pendingMap.delete(key);
        } else {
          hasApplicable = true;
        }
      }
      if (!hasApplicable) return list;
      const currentSelfPeerId = selfPeerIdRef.current;
      const merged = list.map((agent) => {
        const key = `${normalizePeerId(agent.nodeId, currentSelfPeerId)}:${agent.id}`;
        const entry = pendingMap.get(key);
        if (!entry || entry.appliedAtRefreshSeq < seq) return agent;
        const p = entry.patch;
        return {
          ...agent,
          ...p,
          ...(typeof p.exp === 'number' && typeof agent.exp === 'number'
            ? { exp: Math.max(agent.exp, p.exp) }
            : {}),
          ...(typeof p.expTokens === 'number' && typeof agent.expTokens === 'number'
            ? { expTokens: Math.max(agent.expTokens, p.expTokens) }
            : {}),
          ...(typeof p.level === 'number' && typeof agent.level === 'number'
            ? { level: Math.max(agent.level, p.level) }
            : {}),
        };
      });
      pendingMap.clear();
      return merged;
    },
    [],
  );

  const refreshAgents = useCallback(async (): Promise<AgentRecord[]> => {
    const seq = ++refreshSeqRef.current;
    inFlightRefreshCountRef.current += 1;
    const requestStartedAt = Date.now();
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.agents.list({ scope: 'all', includeArchived: true });
      if (refreshSeqRef.current !== seq) {
        return rawAgentsRef.current;
      }
      // Graceful tolerance while backend Phase 1 has not restarted yet (404/501/HTML fallback).
      if (response.status === 404 || response.status === 501) {
        if (mountedRef.current && refreshSeqRef.current === seq) {
          rawAgentsRef.current = [];
          setRawAgents([]);
        }
        return [];
      }
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) {
        if (mountedRef.current && refreshSeqRef.current === seq) {
          rawAgentsRef.current = [];
          setRawAgents([]);
        }
        return [];
      }
      const payload = await readApiJson<AgentsListResponse>(response);
      if (refreshSeqRef.current !== seq) {
        return rawAgentsRef.current;
      }
      const rawList = Array.isArray(payload.agents) ? payload.agents : [];
      const prevByKey = new Map<string, AgentRecord>();
      for (const prevAgent of rawAgentsRef.current) {
        prevByKey.set(`${normalizePeerId(prevAgent.nodeId, selfPeerIdRef.current)}:${prevAgent.id}`, prevAgent);
      }
      const preservedList = rawList.map((incoming) => {
        if (
          incoming.model !== undefined
          && incoming.reasoningEffort !== undefined
          && incoming.serviceTier !== undefined
        ) {
          return incoming;
        }
        const prev = prevByKey.get(`${normalizePeerId(incoming.nodeId, selfPeerIdRef.current)}:${incoming.id}`);
        if (!prev || prev.provider !== incoming.provider) {
          return incoming;
        }
        const keepModel = incoming.model === undefined && prev.model !== undefined;
        const keepEffort = incoming.reasoningEffort === undefined && prev.reasoningEffort !== undefined;
        const keepServiceTier = incoming.serviceTier === undefined && prev.serviceTier !== undefined;
        if (!keepModel && !keepEffort && !keepServiceTier) {
          return incoming;
        }
        return {
          ...incoming,
          ...(keepModel ? { model: prev.model } : {}),
          ...(keepEffort ? { reasoningEffort: prev.reasoningEffort } : {}),
          ...(keepServiceTier ? { serviceTier: prev.serviceTier } : {}),
        };
      });
      const list = mergePendingPatchesIntoRoster(preservedList, seq);
      if (mountedRef.current && refreshSeqRef.current === seq) {
        rawAgentsRef.current = list;
        setRawAgents(list);
        setOptimisticIdleSessions((prev) => {
          const entries = Object.entries(prev);
          if (entries.length === 0) return prev;
          let changed = false;
          const next: Record<string, number> = {};
          for (const [sid, exitedAt] of entries) {
            if (exitedAt > requestStartedAt) {
              next[sid] = exitedAt;
            } else {
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      return list;
    } catch (err) {
      // Non-fatal fallback: keep empty/previous state cleanly while surfacing the error message.
      if (mountedRef.current && refreshSeqRef.current === seq) {
        setError(err instanceof Error && err.message ? err.message : '加载团队成员失败');
      }
      return [];
    } finally {
      inFlightRefreshCountRef.current = Math.max(0, inFlightRefreshCountRef.current - 1);
      if (mountedRef.current && inFlightRefreshCountRef.current === 0) {
        setIsLoading(false);
        setHasCompletedInitialAgentsLoad(true);
      }
    }
  }, [mergePendingPatchesIntoRoster]);

  const refreshTemplates = useCallback(async (): Promise<AgentTemplatesResponse | null> => {
    setIsLoadingTemplates(true);
    try {
      const response = await api.agents.listTemplates();
      if (response.status === 404 || response.status === 501) {
        if (mountedRef.current) {
          setGlobalTemplate(null);
        }
        return null;
      }
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) {
        if (mountedRef.current) {
          setGlobalTemplate(null);
        }
        return null;
      }
      const payload = await readApiJson<Partial<AgentTemplatesResponse>>(response);
      const nextGlobal = payload.globalTemplate ?? null;
      if (mountedRef.current) {
        setGlobalTemplate(nextGlobal);
      }
      return nextGlobal
        ? { globalTemplate: nextGlobal }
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
            !isLocalNode(nodeId, selfPeerId)
            && !rawAgentsRef.current.some((agent) => normalizePeerId(agent.nodeId, selfPeerId) === nodeId),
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
          !isLocalNode(nodeId, selfPeerId)
          && !rawAgentsRef.current.some((agent) => normalizePeerId(agent.nodeId, selfPeerId) === nodeId),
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
    selfPeerId,
  ]);

  // Auto-refresh team roster from local mirror on sync_delta, nodes_updated, unpair, and progression events.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleAgentsChanged = () => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      void refreshAgents();
    };
    const handleSyncDelta = (event: Event) => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      const detail = (event as CustomEvent<Partial<SyncDeltaEvent>>).detail;
      const domains = Array.isArray(detail?.domains) ? detail.domains : [];
      if (
        domains.length === 0
        || domains.includes('agent')
        || domains.includes('node')
        || domains.includes('task_member')
      ) {
        void refreshAgents();
      }
    };
    const handleNodesUpdated = () => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      void refreshAgents();
    };
    const handleNodeUnpaired = (event: Event) => {
      const detail = (event as CustomEvent<{ nodeId?: string; peerId?: string }>).detail;
      const unpairedPeerId = normalizePeerId(detail?.peerId ?? detail?.nodeId, selfPeerId);
      if (unpairedPeerId && mountedRef.current) {
        setRawAgents((prev) => {
          const next = prev.filter((agent) => normalizePeerId(agent.nodeId, selfPeerId) !== unpairedPeerId);
          publishAgentsSnapshot(next);
          return next;
        });
        setExplicitMembersByKey((prev) => {
          const next: Record<string, ProjectMemberRecord[]> = {};
          for (const [key, list] of Object.entries(prev)) {
            if (!key.startsWith(`${unpairedPeerId}:`)) {
              next[key] = list.filter((m) => normalizePeerId(m.agentNodeId, selfPeerId) !== unpairedPeerId);
            }
          }
          return next;
        });
      }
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
      const targetNodeId = normalizePeerId(detail.nodeId, selfPeerId);

      const idx = rawAgentsRef.current.findIndex(
        (agent) => normalizePeerId(agent.nodeId, selfPeerId) === targetNodeId && agent.id === targetAgentId,
      );
      if (idx < 0) {
        if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
        void refreshAgents();
        return;
      }

      const existing = rawAgentsRef.current[idx];
      // Progression push frames carry `sessionId` for attribution only and MUST NEVER overwrite
      // authoritative session ownership (a late pre-switch frame carrying `old-agy` or `null`
      // would otherwise corrupt a switched agent into mixed `codex + old-agy` state).
      const progressionPatch: Partial<AgentRecord> = {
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
      const patched: AgentRecord = {
        ...existing,
        ...progressionPatch,
      };
      const next = [...rawAgentsRef.current];
      next[idx] = patched;
      recordPendingAgentPatch(targetNodeId, targetAgentId, progressionPatch);
      rawAgentsRef.current = next;
      setRawAgents(next);
      publishAgentsSnapshot(next);
    };
    window.addEventListener('friday:agents-changed', handleAgentsChanged);
    window.addEventListener('friday:agents-updated', handleAgentsChanged);
    window.addEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
    window.addEventListener(FRIDAY_NODES_UPDATED_EVENT, handleNodesUpdated);
    window.addEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
    window.addEventListener('friday:agent-templates-changed', handleTemplatesChanged);
    window.addEventListener('friday:agent-progression-updated', handleProgressionUpdated);
    return () => {
      window.removeEventListener('friday:agents-changed', handleAgentsChanged);
      window.removeEventListener('friday:agents-updated', handleAgentsChanged);
      window.removeEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
      window.removeEventListener(FRIDAY_NODES_UPDATED_EVENT, handleNodesUpdated);
      window.removeEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
      window.removeEventListener('friday:agent-templates-changed', handleTemplatesChanged);
      window.removeEventListener('friday:agent-progression-updated', handleProgressionUpdated);
    };
  }, [hasAuthenticatedUser, isAuthLoading, recordPendingAgentPatch, refreshAgents, refreshTemplates, selfPeerId]);

  // Watch local busySessionIds transitions (busy -> idle):
  // - 0ms optimistic clear for exited sessions so UI spinners never stick on stale rawAgents.busy=true;
  // - 300ms debounced refreshAgents() to hydrate authoritative backend state.
  const busySessionKey = useMemo(
    () => (busySessionIds ? [...busySessionIds].sort().join('\u0000') : ''),
    [busySessionIds],
  );

  useEffect(() => {
    if (!busySessionIds) {
      prevBusySessionIdsRef.current = null;
      return undefined;
    }

    const currentSet = new Set(busySessionIds);
    const prevSet = prevBusySessionIdsRef.current;
    prevBusySessionIdsRef.current = currentSet;

    if (!prevSet) {
      return undefined;
    }

    const exitedIds: string[] = [];
    for (const id of prevSet) {
      if (!currentSet.has(id)) {
        exitedIds.push(id);
      }
    }

    const reenteredIds: string[] = [];
    for (const id of currentSet) {
      if (!prevSet.has(id)) {
        reenteredIds.push(id);
      }
    }

    if (exitedIds.length > 0 || reenteredIds.length > 0) {
      const now = Date.now();
      setOptimisticIdleSessions((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of reenteredIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        for (const id of exitedIds) {
          next[id] = now;
          changed = true;
        }
        return changed ? next : prev;
      });
    }

    if (exitedIds.length === 0) {
      return;
    }
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) {
      return;
    }

    // Store timer in ref so another session entering busySessionIds does NOT cancel
    // a pending busy -> idle refresh scheduled for an earlier exited session.
    if (busyExitRefreshTimerRef.current !== null) {
      clearTimeout(busyExitRefreshTimerRef.current);
    }
    busyExitRefreshTimerRef.current = setTimeout(() => {
      busyExitRefreshTimerRef.current = null;
      if (mountedRef.current) {
        void refreshAgents();
      }
    }, BUSY_EXIT_REFRESH_DEBOUNCE_MS);
  }, [busySessionIds, busySessionKey, hasAuthenticatedUser, isAuthLoading, refreshAgents]);

  // Cold-start / race self-heal: if rawAgents still reports a local agent as busy/running
  // while busySessionIds does not include its sessionId (e.g. /api/agents ran right as a reply finished
  // and /api/sessions/running first poll was already empty), schedule a single bounded delayed refresh.
  const staleLocalBusySignature = useMemo(() => {
    if (!hasCompletedInitialAgentsLoad || !busySessionIds) return '';
    const staleKeys: string[] = [];
    for (const agent of rawAgents) {
      const nid = normalizePeerId(agent.nodeId, selfPeerId);
      if (!isLocalNode(nid, selfPeerId)) continue;
      if (!agent.busy && agent.ptyState !== 'running') continue;
      if (agent.sessionId && (busySessionIds.has(agent.sessionId) || agent.sessionId in optimisticIdleSessions)) {
        continue;
      }
      staleKeys.push(`${agent.id}:${agent.sessionId ?? ''}:${agent.updatedAt ?? ''}`);
    }
    return staleKeys.sort().join('|');
  }, [busySessionIds, hasCompletedInitialAgentsLoad, optimisticIdleSessions, rawAgents, selfPeerId]);

  useEffect(() => {
    if (!staleLocalBusySignature) {
      staleBusyHealSignatureRef.current = '';
      return undefined;
    }
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) {
      return undefined;
    }
    if (staleBusyHealSignatureRef.current === staleLocalBusySignature) {
      return undefined;
    }

    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      staleBusyHealSignatureRef.current = staleLocalBusySignature;
      void refreshAgents();
    }, STALE_BUSY_SELF_HEAL_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgents, staleLocalBusySignature]);

  const offlineRemoteNodeIds = useMemo(() => {
    const set = new Set<string>();
    for (const node of nodesContext?.nodes ?? []) {
      const nid = normalizePeerId(node.id, selfPeerId);
      if (isRemoteNode(nid, selfPeerId) && !node.isLocal && node.status !== 'online') {
        set.add(nid);
      }
    }
    return set;
  }, [nodesContext?.nodes, selfPeerId]);

  // v3.0.0 Local-First: Keep ALL paired agents (including offline remote peers) in the mirror roster so
  // Team, Pokédex, and AgentDetailDrawer never drop offline peers; zero out ephemeral live state
  // (`alive`/`busy`/`ptyState`) in 0ms on disconnect while preserving persistent profile/avatar/level/EXP.
  const agents = useMemo<AgentRecord[]>(() => {
    if (rawAgents.length === 0) return rawAgents;
    const hasOptimisticIdle = Object.keys(optimisticIdleSessions).length > 0;
    let changed = false;
    const next = rawAgents.map((agent) => {
      const nid = normalizePeerId(agent.nodeId, selfPeerId);
      if (offlineRemoteNodeIds.has(nid)) {
        if (!agent.alive && !agent.busy && (agent.ptyState === 'exited' || !agent.ptyState)) {
          return agent;
        }
        changed = true;
        return { ...agent, alive: false, busy: false, ptyState: 'exited' as const };
      }
      if (isLocalNode(nid, selfPeerId) && agent.sessionId) {
        if (busySessionIds && busySessionIds.size > 0 && busySessionIds.has(agent.sessionId)) {
          if (agent.alive && agent.busy && agent.ptyState === 'running') {
            return agent;
          }
          changed = true;
          return { ...agent, alive: true, busy: true, ptyState: 'running' as const };
        }
        if (hasOptimisticIdle && agent.sessionId in optimisticIdleSessions) {
          if (!agent.busy && agent.ptyState !== 'running') {
            return agent;
          }
          changed = true;
          return {
            ...agent,
            busy: false,
            ptyState: agent.alive ? ('idle' as const) : ('exited' as const),
          };
        }
      }
      return agent;
    });
    return changed ? next : rawAgents;
  }, [busySessionIds, offlineRemoteNodeIds, optimisticIdleSessions, rawAgents, selfPeerId]);

  // Keep peer modules (KanbanBoard, TaskDetailDrawer, GroupChatContext) synced with 0ms live overlay changes.
  useEffect(() => {
    if (!hasCompletedInitialAgentsLoad && agents.length === 0) return;
    publishAgentsSnapshot(agents);
  }, [agents, hasCompletedInitialAgentsLoad]);

  const membersByProjectKey = useMemo<Record<string, ProjectMemberRecord[]>>(() => {
    const derived = deriveMembersMapFromAgents(agents);
    const explicitEntries = Object.entries(explicitMembersByKey);
    if (explicitEntries.length === 0) return derived;

    const agentsByKey = new Map<string, AgentRecord>(
      agents.map((agent) => [`${normalizePeerId(agent.nodeId, selfPeerId)}:${agent.id}`, agent]),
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
  }, [agents, explicitMembersByKey, selfPeerId]);

  const getProjectMembers = useCallback(
    (projectId: string, projectNodeId?: string | null): ProjectMemberRecord[] => {
      const key = getProjectMemberKey(projectId, normalizePeerId(projectNodeId, selfPeerId));
      return membersByProjectKey[key] ?? EMPTY_MEMBERS;
    },
    [membersByProjectKey, selfPeerId],
  );

  const createAgent = useCallback(
    async (input: CreateAgentInput, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const outboundInitialProjects = input.initialProjects?.map((proj) => ({
        ...proj,
        projectNodeId: normalizePeerId(proj.projectNodeId, selfPeerId),
      }));
      const outboundInput = outboundInitialProjects
        ? { ...input, initialProjects: outboundInitialProjects }
        : input;
      const response = await api.agents.create(
        outboundInput as Parameters<typeof api.agents.create>[0],
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const created = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && created?.id) {
        setRawAgents((prev) => {
          const exists = prev.some(
            (item) => item.id === created.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(created.nodeId, selfPeerId),
          );
          if (exists) {
            return prev.map((item) =>
              item.id === created.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(created.nodeId, selfPeerId)
                ? { ...item, ...created, nodeId: targetNode, nodeName: created.nodeName || item.nodeName }
                : item,
            );
          }
          return [...prev, created];
        });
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
    [refreshAgents, refreshTemplates, selfPeerId],
  );

  const updateAgent = useCallback(
    async (agentId: string, patch: UpdateAgentInput, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const response = await api.agents.update(
        agentId,
        patch as Parameters<typeof api.agents.update>[1],
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        const resolvedModel = updated.model !== undefined ? updated.model : patch.model;
        const resolvedEffort =
          updated.reasoningEffort !== undefined ? updated.reasoningEffort : patch.reasoningEffort;
        const resolvedServiceTier =
          updated.serviceTier !== undefined ? updated.serviceTier : patch.serviceTier;
        const normalizedUpdated: AgentRecord = {
          ...updated,
          nodeId: targetNode,
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(resolvedEffort !== undefined ? { reasoningEffort: resolvedEffort } : {}),
          ...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {}),
        };
        recordPendingAgentPatch(targetNode, updated.id, normalizedUpdated);
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(updated.nodeId, selfPeerId)
              ? {
                  ...item,
                  ...normalizedUpdated,
                  ...(normalizedUpdated.model === undefined && item.model !== undefined ? { model: item.model } : {}),
                  ...(normalizedUpdated.reasoningEffort === undefined && item.reasoningEffort !== undefined
                    ? { reasoningEffort: item.reasoningEffort }
                    : {}),
                  ...(normalizedUpdated.serviceTier === undefined && item.serviceTier !== undefined
                    ? { serviceTier: item.serviceTier }
                    : {}),
                  nodeId: targetNode,
                  nodeName: updated.nodeName || item.nodeName,
                }
              : item,
          );
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      return updated;
    },
    [recordPendingAgentPatch, selfPeerId],
  );

  const resetAgentSession = useCallback(
    async (agentId: string, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const response = await api.agents.resetSession(
        agentId,
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        recordPendingAgentPatch(targetNode, updated.id, {
          ...updated,
          sessionId: updated.sessionId ?? null,
          alive: false,
          busy: false,
          nodeId: targetNode,
        });
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(updated.nodeId, selfPeerId)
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
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      await refreshAgents();
      return updated;
    },
    [recordPendingAgentPatch, refreshAgents, selfPeerId],
  );

  const switchAgentProvider = useCallback(
    async (
      agentId: string,
      input: SwitchAgentProviderInput,
      nodeId?: string,
    ): Promise<SwitchAgentProviderResult> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const result = await submitSwitchAgentProvider(agentId, input, targetNode, selfPeerId);
      const updated = result.agent;
      if (mountedRef.current && updated?.id) {
        recordPendingAgentPatch(targetNode, updated.id, {
          ...updated,
          provider: updated.provider,
          sessionId: updated.sessionId ?? null,
          alive: updated.alive ?? false,
          busy: updated.busy ?? false,
          nodeId: targetNode,
        });
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(updated.nodeId, selfPeerId)
              ? {
                  ...item,
                  ...updated,
                  provider: updated.provider,
                  sessionId: updated.sessionId ?? null,
                  alive: updated.alive ?? false,
                  busy: updated.busy ?? false,
                  nodeId: targetNode,
                  nodeName: updated.nodeName || item.nodeName,
                }
              : item,
          );
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: {
              agentId,
              nodeId: targetNode,
              provider: updated?.provider,
              sessionId: updated?.sessionId ?? null,
              previousSessionId: result.switchResult?.archivedSessionId ?? null,
            },
          }),
        );
      }
      await refreshAgents();
      return result;
    },
    [recordPendingAgentPatch, refreshAgents, selfPeerId],
  );

  const deleteAgent = useCallback(
    async (agentId: string, nodeId?: string): Promise<void> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const response = await api.agents.delete(
        agentId,
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      await readApiJson<{ ok?: boolean; agentId?: string }>(response);
      if (mountedRef.current) {
        setRawAgents((prev) => {
          const next = prev.filter(
            (item) => !(item.id === agentId && normalizePeerId(item.nodeId, selfPeerId) === targetNode),
          );
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      await refreshAgents();
    },
    [refreshAgents, selfPeerId],
  );

  const toggleEverstone = useCallback(
    async (agentId: string, everstone: boolean, nodeId?: string): Promise<AgentRecord> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const response = await api.agents.update(
        agentId,
        { everstone },
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      const payload = await readApiJson<AgentSingleResponse & Partial<AgentRecord>>(response);
      const updated = normalizeRemoteAgentRecord(
        (payload.agent ?? payload) as AgentRecord,
        targetNode,
      );
      if (mountedRef.current && updated?.id) {
        recordPendingAgentPatch(targetNode, updated.id, { ...updated, nodeId: targetNode });
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === updated.id && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(updated.nodeId, selfPeerId)
              ? {
                  ...item,
                  ...updated,
                  ...(updated.model === undefined && item.model !== undefined ? { model: item.model } : {}),
                  ...(updated.reasoningEffort === undefined && item.reasoningEffort !== undefined
                    ? { reasoningEffort: item.reasoningEffort }
                    : {}),
                  ...(updated.serviceTier === undefined && item.serviceTier !== undefined
                    ? { serviceTier: item.serviceTier }
                    : {}),
                  nodeId: targetNode,
                  nodeName: updated.nodeName || item.nodeName,
                }
              : item,
          );
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      return updated;
    },
    [recordPendingAgentPatch, selfPeerId],
  );

  const evolveAgent = useCallback(
    async (
      agentId: string,
      targetPokemonId?: number,
      nodeId?: string,
    ): Promise<EvolveAgentResult> => {
      const targetNode = normalizePeerId(nodeId, selfPeerId);
      const response = await api.agents.evolve(
        agentId,
        typeof targetPokemonId === 'number' ? { targetPokemonId } : {},
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
      );
      const rawResult = await readApiJson<EvolveAgentResult>(response);
      const normalizedAgent = rawResult?.agent
        ? normalizeRemoteAgentRecord(rawResult.agent, targetNode)
        : rawResult?.agent;
      const result: EvolveAgentResult = normalizedAgent
        ? { ...rawResult, agent: normalizedAgent }
        : rawResult;
      if (mountedRef.current && result?.agent?.id) {
        recordPendingAgentPatch(targetNode, result.agent.id, { ...result.agent, nodeId: targetNode });
        setRawAgents((prev) => {
          const next = prev.map((item) =>
            item.id === result.agent.id
            && normalizePeerId(item.nodeId, selfPeerId) === normalizePeerId(result.agent.nodeId, selfPeerId)
              ? {
                  ...item,
                  ...result.agent,
                  nodeId: targetNode,
                  nodeName: result.agent.nodeName || item.nodeName,
                }
              : item,
          );
          rawAgentsRef.current = next;
          publishAgentsSnapshot(next);
          return next;
        });
      }
      if (typeof window !== 'undefined') {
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
    [recordPendingAgentPatch, refreshAgents, selfPeerId],
  );

  const membersByProjectKeyRef = useRef<Record<string, ProjectMemberRecord[]>>(membersByProjectKey);

  useEffect(() => {
    membersByProjectKeyRef.current = membersByProjectKey;
  }, [membersByProjectKey]);

  const refreshProjectMembers = useCallback(
    async (projectId: string, projectNodeId?: string): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizePeerId(projectNodeId, selfPeerId);
      const key = getProjectMemberKey(projectId, targetNode);
      try {
        const response = await api.tasks.listMembers(
          projectId,
          isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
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
    [selfPeerId],
  );

  const addProjectMember = useCallback(
    async (
      projectId: string,
      input: AddProjectMemberInput,
      projectNodeId?: string,
    ): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizePeerId(projectNodeId, selfPeerId);
      const key = getProjectMemberKey(projectId, targetNode);
      const outboundAgentNodeId = input.agentNodeId?.trim()
        ? normalizePeerId(input.agentNodeId, selfPeerId)
        : undefined;
      const response = await api.tasks.addMember(
        projectId,
        {
          agentId: input.agentId,
          ...(outboundAgentNodeId ? { agentNodeId: outboundAgentNodeId } : {}),
          ...(input.memberRole ? { memberRole: input.memberRole } : {}),
        },
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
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
              agentNodeId: normalizePeerId(input.agentNodeId ?? targetNode, selfPeerId),
              memberRole: input.memberRole ?? 'member',
              joinedAt: new Date().toISOString(),
              unboundAt: null,
            };
        const filtered = existing.filter(
          (item) =>
            !(
              item.agentId === added.agentId
              && normalizePeerId(item.agentNodeId, selfPeerId) === normalizePeerId(added.agentNodeId, selfPeerId)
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
    [refreshAgents, selfPeerId],
  );

  const removeProjectMember = useCallback(
    async (
      projectId: string,
      agentId: string,
      projectNodeId?: string,
    ): Promise<ProjectMemberRecord[]> => {
      const targetNode = normalizePeerId(projectNodeId, selfPeerId);
      const key = getProjectMemberKey(projectId, targetNode);
      const response = await api.tasks.removeMember(
        projectId,
        agentId,
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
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
    [refreshAgents, selfPeerId],
  );

  const closeTask = useCallback(
    async (
      projectId: string,
      mode: TaskCloseMode,
      projectNodeId?: string,
    ): Promise<CloseTaskResult> => {
      const targetNode = normalizePeerId(projectNodeId, selfPeerId);
      const key = getProjectMemberKey(projectId, targetNode);
      const response = await api.tasks.close(
        projectId,
        { mode },
        isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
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
    [refreshAgents, selfPeerId],
  );

  const value = useMemo<AgentsContextValue>(
    () => ({
      agents,
      isLoading,
      error,
      globalTemplate,
      isLoadingTemplates,
      refreshTemplates,
      membersByProjectKey,
      getProjectMembers,
      refreshAgents,
      createAgent,
      updateAgent,
      resetAgentSession,
      switchAgentProvider,
      deleteAgent,
      toggleEverstone,
      evolveAgent,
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
      resetAgentSession,
      switchAgentProvider,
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
