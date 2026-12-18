import { isValidPokemonOrMegaId } from '@/modules/group-chat/pokemonAvatars';
import {
  getMegaVariantMapSnapshot,
  getShinyVariantMapSnapshot,
  resolveActiveAgentDisplayAvatarId,
  type MegaVariantMap,
  type ShinyVariantMap,
} from '@/shared/megaVariantStore';
import { COORDINATOR_TASK_ID, normalizePeerId } from '@/shared/nodeRouting';
import { getNodeProviderProbes, type SharedProviderProbeInfo } from '@/shared/providerProbesStore';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';

export type AgentAvatarSourceProject = {
  projectId?: string | null;
  projectTitle?: string | null;
};

export type AgentAvatarSourceRecord = {
  id: string;
  nodeId?: string | null;
  nodeName?: string | null;
  name?: string | null;
  sessionId?: string | null;
  isCoordinator?: boolean;
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  status?: string | null;
  alive?: boolean;
  busy?: boolean;
  workspaceDir?: string | null;
  avatarPokemonId?: number | null;
  level?: number | null;
  isMaxLevel?: boolean;
  projects?: AgentAvatarSourceProject[] | null;
};

export type AuthoritativeAgentMeta = {
  id: string;
  nodeId: string;
  nodeName?: string | null;
  name: string | null;
  sessionId: string | null;
  isCoordinator: boolean;
  provider?: string | null;
  status?: string | null;
  alive?: boolean;
  busy?: boolean;
  workspaceDir?: string | null;
  avatarPokemonId: number | null;
  level?: number | null;
  isMaxLevel?: boolean;
  primaryProjectId?: string | null;
  primaryProjectTitle?: string | null;
};

export type AgentAvatarIndex = {
  byAgentId: ReadonlyMap<string, number>;
  bySessionId: ReadonlyMap<string, number>;
  metaByAgentId?: ReadonlyMap<string, AuthoritativeAgentMeta>;
  metaBySessionId?: ReadonlyMap<string, AuthoritativeAgentMeta>;
};

export const EMPTY_AGENT_AVATAR_INDEX: AgentAvatarIndex = {
  byAgentId: new Map<string, number>(),
  bySessionId: new Map<string, number>(),
  metaByAgentId: new Map<string, AuthoritativeAgentMeta>(),
  metaBySessionId: new Map<string, AuthoritativeAgentMeta>(),
};

function readValidPokemonId(value?: number | null): number | null {
  return isValidPokemonOrMegaId(value) ? value : null;
}

export type BuildAgentAvatarIndexOptions = {
  /**
   * When true, substitutes active Mega Evolution / Primal Reversion / Shiny form IDs for eligible
   * non-archived agents.
   */
  resolveMega?: boolean;
  providersByNode?: ReadonlyMap<string, readonly SharedProviderProbeInfo[]>;
  megaVariantMap?: MegaVariantMap;
  shinyVariantMap?: ShinyVariantMap;
  selfPeerId?: string;
};

function readValidPokemonLevel(value?: number | null): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100
    ? value
    : null;
}

/** Normalizes any peer/node identifier to a canonical `peerId`. */
export function normalizeAvatarNodeId(nodeId?: string | null): string {
  return normalizePeerId(nodeId);
}

function hasAnyIndexEntries(index?: AgentAvatarIndex | null): index is AgentAvatarIndex {
  if (!index) return false;
  return (
    index.byAgentId.size > 0
    || index.bySessionId.size > 0
    || (index.metaByAgentId?.size ?? 0) > 0
    || (index.metaBySessionId?.size ?? 0) > 0
  );
}

/** Builds a node-scoped authoritative metadata + `avatarPokemonId` lookup from `/api/agents?scope=all` records. */
export function buildAgentAvatarIndex(
  agents: readonly AgentAvatarSourceRecord[],
  options?: BuildAgentAvatarIndexOptions,
): AgentAvatarIndex {
  const byAgentId = new Map<string, number>();
  const bySessionId = new Map<string, number>();
  const metaByAgentId = new Map<string, AuthoritativeAgentMeta>();
  const metaBySessionId = new Map<string, AuthoritativeAgentMeta>();
  const shouldResolveMega = options?.resolveMega === true;
  const megaVariantMap = shouldResolveMega
    ? (options?.megaVariantMap ?? getMegaVariantMapSnapshot())
    : undefined;
  const shinyVariantMap = shouldResolveMega
    ? (options?.shinyVariantMap ?? getShinyVariantMapSnapshot())
    : undefined;

  for (const agent of agents) {
    const normNode = normalizeAvatarNodeId(agent.nodeId);
    const cleanId = agent.id?.trim();
    const cleanSessionRaw = agent.sessionId?.trim() || null;
    const cleanSessionLower = cleanSessionRaw?.toLowerCase() || '';
    const baseAvatarId = readValidPokemonId(agent.avatarPokemonId);
    let avatarId = baseAvatarId;
    if (shouldResolveMega && baseAvatarId !== null && agent.status !== 'archived') {
      const nodeProbes = options?.providersByNode?.get(normNode) ?? getNodeProviderProbes(normNode);
      const activeFormId = resolveActiveAgentDisplayAvatarId(
        {
          id: cleanId ?? null,
          nodeId: normNode,
          provider: agent.provider ?? 'agy',
          model: agent.model ?? null,
          reasoningEffort: agent.reasoningEffort ?? null,
          avatarPokemonId: baseAvatarId,
          status: agent.status ?? undefined,
        },
        {
          availableProviders: nodeProbes,
          megaVariantMap,
          shinyVariantMap,
          selfPeerId: options?.selfPeerId,
        },
      );
      if (activeFormId !== null) {
        avatarId = activeFormId;
      }
    }
    const validLevel = readValidPokemonLevel(agent.level);
    const isMaxLevel = typeof agent.isMaxLevel === 'boolean'
      ? agent.isMaxLevel
      : validLevel === 100;
    const firstProject = Array.isArray(agent.projects)
      ? agent.projects.find((project) => Boolean(project?.projectId?.trim()))
      : undefined;
    const isAlive = typeof agent.alive === 'boolean' ? agent.alive : undefined;
    const isBusy =
      typeof agent.busy === 'boolean'
        ? (isAlive === false ? false : agent.busy)
        : undefined;
    const meta: AuthoritativeAgentMeta = {
      id: cleanId || '',
      nodeId: normNode,
      nodeName: agent.nodeName?.trim() || null,
      name: agent.name?.trim() || null,
      sessionId: cleanSessionRaw,
      isCoordinator: agent.isCoordinator === true,
      provider: agent.provider?.trim() || null,
      status: agent.status?.trim() || null,
      alive: isAlive,
      busy: isBusy,
      workspaceDir: agent.workspaceDir?.trim() || null,
      avatarPokemonId: avatarId,
      level: validLevel,
      isMaxLevel,
      primaryProjectId: firstProject?.projectId?.trim() || null,
      primaryProjectTitle: firstProject?.projectTitle?.trim() || null,
    };

    if (cleanId) {
      metaByAgentId.set(`${normNode}:${cleanId}`, meta);
      if (avatarId !== null) {
        byAgentId.set(`${normNode}:${cleanId}`, avatarId);
      }
    }
    if (cleanSessionLower) {
      metaBySessionId.set(`${normNode}:${cleanSessionLower}`, meta);
      if (avatarId !== null) {
        bySessionId.set(`${normNode}:${cleanSessionLower}`, avatarId);
      }
    }
  }

  return { byAgentId, bySessionId, metaByAgentId, metaBySessionId };
}

function findActiveCoordinatorMetaForNode(
  normNode: string,
  metaByAgentId?: ReadonlyMap<string, AuthoritativeAgentMeta>,
): AuthoritativeAgentMeta | null {
  if (!metaByAgentId || metaByAgentId.size === 0) return null;
  let fallback: AuthoritativeAgentMeta | null = null;
  for (const meta of metaByAgentId.values()) {
    if (meta.nodeId !== normNode) continue;
    if (meta.status === 'archived') continue;
    if (!meta.isCoordinator) continue;
    if (meta.alive) return meta;
    if (!fallback) fallback = meta;
  }
  return fallback;
}

/** Looks up full-network authoritative agent metadata (`name`, `sessionId`, `isCoordinator`, `avatarPokemonId`) for a local or remote agent/session/task. */
export function lookupAuthoritativeAgentMeta(
  target: {
    nodeId?: string | null;
    agentId?: string | null;
    taskId?: string | null;
    sessionId?: string | null;
  },
  index?: AgentAvatarIndex | null,
): AuthoritativeAgentMeta | null {
  if (!index) return null;
  const metaByAgentId = index.metaByAgentId;
  const metaBySessionId = index.metaBySessionId;
  if ((!metaByAgentId || metaByAgentId.size === 0) && (!metaBySessionId || metaBySessionId.size === 0)) {
    return null;
  }
  const normNode = normalizeAvatarNodeId(target.nodeId);
  const agentId = target.agentId?.trim();
  if (agentId && metaByAgentId) {
    const matched = metaByAgentId.get(`${normNode}:${agentId}`);
    if (matched) return matched;
  }
  const sessionId = target.sessionId?.trim().toLowerCase();
  if (sessionId && metaBySessionId) {
    const matched = metaBySessionId.get(`${normNode}:${sessionId}`);
    if (matched) return matched;
  }
  // When an explicit `agentId` was given (e.g. a project member without a session), never fall back to `taskId`
  // so sibling agents sharing the same project `taskId` cannot steal each other's metadata.
  if (!agentId && metaByAgentId) {
    const taskId = target.taskId?.trim();
    if (taskId) {
      const matched = metaByAgentId.get(`${normNode}:${taskId}`);
      if (matched) return matched;
      if (taskId === COORDINATOR_TASK_ID) {
        return findActiveCoordinatorMetaForNode(normNode, metaByAgentId);
      }
    }
  }
  return null;
}

function extractAgentIdFromStructuredKey(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !trimmed.startsWith('agent:')) return null;
  const rest = trimmed.slice('agent:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return rest.slice(sep + 1).trim() || null;
}

/**
 * Returns true when a member / channel participant / DM peer resolves in `agentAvatarIndex`
 * to an archived employee (`status === 'archived'`).
 * Returns false when `index` is absent or the target has no archived record.
 */
export function isArchivedAgentTarget(
  target: {
    nodeId?: string | null;
    agentId?: string | null;
    taskId?: string | null;
    sessionId?: string | null;
    key?: string | null;
    memberId?: string | null;
  },
  index?: AgentAvatarIndex | null,
): boolean {
  if (!index) return false;
  const explicitAgentId =
    target.agentId?.trim()
    || extractAgentIdFromStructuredKey(target.key)
    || extractAgentIdFromStructuredKey(target.memberId)
    || null;
  const meta = lookupAuthoritativeAgentMeta(
    {
      nodeId: target.nodeId,
      agentId: explicitAgentId,
      taskId: target.taskId,
      sessionId: target.sessionId,
    },
    index,
  );
  if (meta?.status !== 'archived') return false;
  const targetSessionLower = target.sessionId?.trim().toLowerCase() || '';
  const metaSessionLower = meta.sessionId?.trim().toLowerCase() || '';
  if (!explicitAgentId && targetSessionLower && metaSessionLower && targetSessionLower !== metaSessionLower) {
    return false;
  }
  return true;
}

/** Looks up the authoritative 1..1025 Pokémon avatar ID for a local or remote agent/session/task. */
export function lookupAuthoritativeAvatarPokemonId(
  target: {
    nodeId?: string | null;
    agentId?: string | null;
    taskId?: string | null;
    sessionId?: string | null;
  },
  index?: AgentAvatarIndex | null,
): number | null {
  if (!hasAnyIndexEntries(index)) {
    return null;
  }
  const normNode = normalizeAvatarNodeId(target.nodeId);
  const agentId = target.agentId?.trim();
  if (agentId) {
    const matched = index.byAgentId.get(`${normNode}:${agentId}`);
    if (matched !== undefined) return matched;
  }
  const sessionId = target.sessionId?.trim().toLowerCase();
  if (sessionId) {
    const matched = index.bySessionId.get(`${normNode}:${sessionId}`);
    if (matched !== undefined) return matched;
  }
  if (!agentId) {
    const taskId = target.taskId?.trim();
    if (taskId) {
      const matched = index.byAgentId.get(`${normNode}:${taskId}`);
      if (matched !== undefined) return matched;
      if (taskId === COORDINATOR_TASK_ID) {
        const coordinatorMeta = findActiveCoordinatorMetaForNode(normNode, index.metaByAgentId);
        if (coordinatorMeta?.avatarPokemonId !== null && coordinatorMeta?.avatarPokemonId !== undefined) {
          return coordinatorMeta.avatarPokemonId;
        }
      }
    }
  }
  return null;
}

type ParticipantWithAvatarFields = GroupChannelSummary['participants'][number] & {
  agentId?: string | null;
  avatarPokemonId?: number | null;
};

/** Hydrates channel participant records with authoritative full-network agent metadata & avatars (covering remote nodes). */
export function hydrateChannelWithAgentAvatarIndex(
  channel: GroupChannelSummary,
  index?: AgentAvatarIndex | null,
): GroupChannelSummary {
  if (!hasAnyIndexEntries(index)) {
    return channel;
  }
  let changed = false;
  const participants = channel.participants.map((participant) => {
    if (participant.kind === 'user') return participant;
    const participantWithMeta = participant as ParticipantWithAvatarFields;
    const lookupTarget = {
      nodeId: participant.nodeId,
      agentId: participantWithMeta.agentId,
      taskId: participant.taskId,
      sessionId: participant.sessionId,
    };
    const meta = lookupAuthoritativeAgentMeta(lookupTarget, index);
    const authoritativeAvatar = lookupAuthoritativeAvatarPokemonId(lookupTarget, index);

    const nextAvatar = authoritativeAvatar !== null ? authoritativeAvatar : participantWithMeta.avatarPokemonId;
    const nextSessionId = !participant.sessionId?.trim() && meta?.sessionId
      ? meta.sessionId
      : participant.sessionId;
    const authoritativeName = meta?.name?.trim() || '';
    const nextLabel = authoritativeName || participant.label;
    const nextSessionLabel = authoritativeName || participant.sessionLabel;

    if (
      nextAvatar === participantWithMeta.avatarPokemonId
      && nextSessionId === participant.sessionId
      && nextLabel === participant.label
      && nextSessionLabel === participant.sessionLabel
    ) {
      return participant;
    }

    changed = true;
    return {
      ...participant,
      ...(nextAvatar !== undefined ? { avatarPokemonId: nextAvatar } : {}),
      ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
      ...(nextLabel !== undefined ? { label: nextLabel } : {}),
      ...(nextSessionLabel !== undefined ? { sessionLabel: nextSessionLabel } : {}),
    };
  });
  return changed ? { ...channel, participants } : channel;
}

/** Hydrates live member records with authoritative full-network agent metadata, display names, and avatars. */
export function hydrateMembersWithAgentAvatarIndex(
  members: GroupMemberRecord[],
  index?: AgentAvatarIndex | null,
): GroupMemberRecord[] {
  if (!hasAnyIndexEntries(index) || members.length === 0) {
    return members;
  }
  let changed = false;
  const next = members.map((member) => {
    const memberWithMeta = member as GroupMemberRecord & {
      agentId?: string | null;
      avatarPokemonId?: number | null;
    };
    const lookupTarget = {
      nodeId: member.nodeId,
      agentId: memberWithMeta.agentId,
      taskId: member.taskId,
      sessionId: member.sessionId,
    };
    const meta = lookupAuthoritativeAgentMeta(lookupTarget, index);
    const authoritative = lookupAuthoritativeAvatarPokemonId(lookupTarget, index);
    const existingAvatar = memberWithMeta.avatarPokemonId;
    const nextAvatar = authoritative !== null ? authoritative : existingAvatar;
    const authoritativeName = meta?.name?.trim() || '';
    const nextSessionLabel = authoritativeName || member.sessionLabel;
    const nextAgentId = meta?.id || memberWithMeta.agentId;

    if (
      nextAvatar === existingAvatar
      && nextSessionLabel === member.sessionLabel
      && nextAgentId === memberWithMeta.agentId
    ) {
      return member;
    }
    changed = true;
    return {
      ...member,
      ...(nextAvatar !== undefined ? { avatarPokemonId: nextAvatar } : {}),
      ...(nextSessionLabel !== undefined ? { sessionLabel: nextSessionLabel } : {}),
      ...(nextAgentId !== undefined ? { agentId: nextAgentId } : {}),
    } as GroupMemberRecord;
  });
  return changed ? next : members;
}
