import {
  getBasePokemonIdForFormId,
  getPokemonMegaFormById,
  getPokemonShinyFormById,
} from '@shared/pokemonMega';
import {
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  resolveProjectChannelTarget,
  type AgentAvatarIndex,
} from '@/modules/group-chat';
import {
  resolveActiveAgentDisplayAvatarId,
  type MegaVariantMap,
  type ShinyVariantMap,
} from '@/shared/megaVariantStore';
import {
  COORDINATOR_TASK_ID,
  normalizePeerId,
} from '@/shared/nodeRouting';
import { getNodeProviderProbes } from '@/shared/providerProbesStore';
import type {
  AgentRecord,
  GroupChannelSummary,
  GroupMemberRecord,
  GroupMessage,
  WorkbenchNodeInfo,
  WorkbenchTask,
} from '@/shared/types';

export const MAX_LAKESIDE_CREW = 6;
export const MAX_RECENT_HOME_PROJECTS = 5;

/** Floating/airborne Pokémon species given a gentle visual hover offset above the grass bank. */
const FLOATING_POKEMON_IDS = new Set([151, 386, 385, 491, 94, 487, 384, 249, 250, 987]);

export type LakesideCrewMember = {
  /** Stable slot identity key (preserved across busy/idle transitions so sprites never jump). */
  key: string;
  agentId: string | null;
  nodeId: string;
  nodeName: string;
  taskId: string;
  taskTitle: string;
  sessionId: string | null;
  displayName: string;
  pokemonId: number;
  pokemonSrc: string;
  easterEggTitle: string | null;
  /** True when the displayed sprite is a Shiny form (`20001..21025` or `30033..30090`). */
  isShiny: boolean;
  /** Curated Chinese form name when displaying a Shiny or Mega/Primal form (e.g. `黑色烈空坐` / `闪光喷火龙`). */
  formName: string | null;
  busy: boolean;
  alive: boolean;
  isOwner: boolean;
  isFloating: boolean;
};

function resolveCrewFormMeta(pokemonId: number): { isShiny: boolean; formName: string | null } {
  const shiny = getPokemonShinyFormById(pokemonId);
  if (shiny) {
    return { isShiny: true, formName: shiny.chineseName };
  }
  const mega = getPokemonMegaFormById(pokemonId);
  if (mega) {
    return { isShiny: false, formName: mega.chineseName };
  }
  return { isShiny: false, formName: null };
}

export type HomeRecentProjectItem = {
  key: string;
  taskId: string;
  nodeId: string;
  title: string;
  updatedAt: string | null;
  relativeTimeLabel: string;
  channelId: string | null;
  /** Bound member keys/ids for live lakeside lineup preview. */
  memberKeys: readonly string[];
  /** Explicit Pokémon lineup resolved for this project. */
  crew: readonly LakesideCrewMember[];
};

export type HomeUnreadSummary = {
  totalUnread: number;
  attentionCount: number;
  mentionCount: number;
  /** Highest-priority channel to open (`待拍板 > @我 > 未读`). */
  topChannelId: string | null;
  /** Primary display label (`待你拍板` / `有人 @你` / `查看未读`). */
  label: string;
  /** Badge count shown at right end (0 when no unread). */
  badgeCount: number;
};

function toTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Formats concise Chinese relative date labels matching the GBA menu (`刚刚` / `今天` / `昨天` / `周X`). */
export function formatHomeRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  const ts = toTimestampMs(iso);
  if (!ts) return '';
  const diffMs = Math.max(0, nowMs - ts);
  if (diffMs < 10 * 60 * 1000) return '刚刚';
  const now = new Date(nowMs);
  const date = new Date(ts);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfTarget) / (24 * 60 * 60 * 1000));
  if (dayDiff <= 0) {
    const hours = Math.floor(diffMs / (60 * 60 * 1000));
    return hours >= 1 ? `${hours} 小时前` : `${Math.max(1, Math.floor(diffMs / 60_000))} 分钟前`;
  }
  if (dayDiff === 1) return '昨天';
  if (dayDiff < 7) {
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return weekdays[date.getDay()] ?? '';
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** Arranges up to `maxCount` crew items with busy members placed symmetrically in the center. */
export function arrangeCrewBusyCentered(
  items: readonly LakesideCrewMember[],
  maxCount = MAX_LAKESIDE_CREW,
): LakesideCrewMember[] {
  const capped = items.slice(0, maxCount);
  if (capped.length <= 2) return [...capped];

  const busy = capped.filter((item) => item.busy);
  const idle = capped.filter((item) => !item.busy);
  if (busy.length === 0 || idle.length === 0) return [...capped];

  const leftIdleCount = Math.floor(idle.length / 2);
  const leftIdle = idle.slice(0, leftIdleCount);
  const rightIdle = idle.slice(leftIdleCount);
  return [...leftIdle, ...busy, ...rightIdle];
}

/**
 * Stabilizes crew positions across busy/idle state transitions:
 * - Any member already standing on screen keeps its exact slot index (no jumping left/right when status flips).
 * - Newcomers fill vacated slots or append cleanly up to `maxCount`.
 */
export function stabilizeCrewOrder(
  previousKeys: readonly string[],
  nextItems: readonly LakesideCrewMember[],
  maxCount = MAX_LAKESIDE_CREW,
): LakesideCrewMember[] {
  if (previousKeys.length === 0) {
    return arrangeCrewBusyCentered(nextItems, maxCount);
  }
  const byKey = new Map(nextItems.map((item) => [item.key, item]));
  const result: Array<LakesideCrewMember | null> = previousKeys
    .slice(0, maxCount)
    .map((key) => byKey.get(key) ?? null);
  const placedKeys = new Set(result.filter((item): item is LakesideCrewMember => item !== null).map((item) => item.key));
  const newcomers = nextItems.filter((item) => !placedKeys.has(item.key));

  // Fill vacated holes in-place first, then append if under maxCount.
  let newcomerIdx = 0;
  for (let i = 0; i < result.length && newcomerIdx < newcomers.length; i += 1) {
    if (result[i] === null) {
      result[i] = newcomers[newcomerIdx]!;
      newcomerIdx += 1;
    }
  }
  const compacted = result.filter((item): item is LakesideCrewMember => item !== null);
  while (compacted.length < maxCount && newcomerIdx < newcomers.length) {
    compacted.push(newcomers[newcomerIdx]!);
    newcomerIdx += 1;
  }
  return compacted;
}

/** Resolves all active/known non-archived partner records into deduplicated lakeside crew candidates. */
export function buildAllActiveLakesideCrew(params: {
  members: readonly GroupMemberRecord[];
  agents: readonly AgentRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  megaVariantMap?: MegaVariantMap;
  shinyVariantMap?: ShinyVariantMap;
  selfPeerId?: string;
  maxCount?: number;
}): LakesideCrewMember[] {
  const {
    members,
    agents,
    agentAvatarIndex,
    megaVariantMap,
    shinyVariantMap,
    selfPeerId,
    maxCount = MAX_LAKESIDE_CREW,
  } = params;
  const byKey = new Map<string, LakesideCrewMember>();
  const agentsByKey = new Map<string, AgentRecord>();
  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    agentsByKey.set(`${normalizePeerId(agent.nodeId, selfPeerId)}:agent:${agent.id}`, agent);
  }

  // 1. Live members from GroupChatContext (authoritative busy/alive runtime states)
  for (const member of members) {
    const nodeId = normalizePeerId(member.nodeId, selfPeerId);
    const rawAgentId = (member as GroupMemberRecord & { agentId?: string | null }).agentId?.trim() || null;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, agentId: rawAgentId, taskId: member.taskId, sessionId: member.sessionId },
      agentAvatarIndex,
    );
    if (authMeta?.status === 'archived') continue;

    const agentId = rawAgentId || null;
    const key = agentId ? `${nodeId}:agent:${agentId}` : `${nodeId}:${member.taskId}:${member.sessionId}`;
    const matchedAgent = agentId ? agentsByKey.get(key) : undefined;
    const indexedAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId, agentId, taskId: member.taskId, sessionId: member.sessionId },
      agentAvatarIndex,
    );
    const fallbackResolvedAvatarId =
      indexedAvatarId == null && matchedAgent
        ? resolveActiveAgentDisplayAvatarId(matchedAgent, {
            availableProviders: getNodeProviderProbes(nodeId),
            megaVariantMap,
            shinyVariantMap,
            selfPeerId,
          })
        : null;
    const avatarId = indexedAvatarId ?? fallbackResolvedAvatarId;
    const displayName = authMeta?.name?.trim() || member.sessionLabel?.trim() || member.taskTitle?.trim() || member.taskId;
    const pokemon = getPokemonAvatarForTask(member.taskId, nodeId, displayName, member.sessionId, avatarId);
    const formMeta = resolveCrewFormMeta(pokemon.id);
    const isBusy = Boolean(member.alive && member.busy);
    const existing = byKey.get(key);
    if (existing && (existing.busy || (!isBusy && existing.alive))) continue;

    byKey.set(key, {
      key,
      agentId,
      nodeId,
      nodeName: member.nodeName || nodeId,
      taskId: member.taskId,
      taskTitle: member.taskTitle || member.taskId,
      sessionId: member.sessionId || authMeta?.sessionId || null,
      displayName,
      pokemonId: pokemon.id,
      pokemonSrc: pokemon.src,
      easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
      isShiny: formMeta.isShiny,
      formName: formMeta.formName,
      busy: isBusy,
      alive: Boolean(member.alive),
      isOwner: member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID,
      isFloating: FLOATING_POKEMON_IDS.has(
        getBasePokemonIdForFormId(pokemon.id) ?? pokemon.id,
      ),
    });
  }

  // 2. Supplement with published active agents (when member list is sparse or idle)
  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    const nodeId = normalizePeerId(agent.nodeId, selfPeerId);
    const key = `${nodeId}:agent:${agent.id}`;
    if (byKey.has(key)) continue;

    const isOwner = agent.isCoordinator;
    const taskId = isOwner ? COORDINATOR_TASK_ID : agent.id;
    const indexedAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId, agentId: agent.id, taskId, sessionId: agent.sessionId },
      agentAvatarIndex,
    );
    const avatarId =
      indexedAvatarId
      ?? resolveActiveAgentDisplayAvatarId(agent, {
        availableProviders: getNodeProviderProbes(nodeId),
        megaVariantMap,
        shinyVariantMap,
        selfPeerId,
      })
      ?? agent.avatarPokemonId;
    const pokemon = getPokemonAvatarForTask(taskId, nodeId, agent.name, agent.sessionId, avatarId);
    const formMeta = resolveCrewFormMeta(pokemon.id);
    byKey.set(key, {
      key,
      agentId: agent.id,
      nodeId,
      nodeName: agent.nodeName || nodeId,
      taskId,
      taskTitle: agent.name,
      sessionId: agent.sessionId || null,
      displayName: agent.name,
      pokemonId: pokemon.id,
      pokemonSrc: pokemon.src,
      easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
      isShiny: formMeta.isShiny,
      formName: formMeta.formName,
      busy: Boolean(agent.busy),
      alive: Boolean(agent.alive),
      isOwner,
      isFloating: FLOATING_POKEMON_IDS.has(
        getBasePokemonIdForFormId(pokemon.id) ?? pokemon.id,
      ),
    });
  }

  // Rank: busy > alive > owner > displayName
  const ranked = [...byKey.values()].sort((a, b) => {
    if (a.busy !== b.busy) return a.busy ? -1 : 1;
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    return a.displayName.localeCompare(b.displayName, 'zh-CN');
  });

  return arrangeCrewBusyCentered(ranked, maxCount);
}

/** Builds up to `maxProjects` recent active projects with their bound lakeside crew lineups. */
export function buildRecentHomeProjects(params: {
  tasks: readonly WorkbenchTask[];
  channels: readonly GroupChannelSummary[];
  allCrew: readonly LakesideCrewMember[];
  members: readonly GroupMemberRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  nowMs?: number;
  maxProjects?: number;
}): HomeRecentProjectItem[] {
  const {
    tasks,
    channels,
    allCrew,
    members,
    agentAvatarIndex,
    nowMs = Date.now(),
    maxProjects = MAX_RECENT_HOME_PROJECTS,
  } = params;

  const crewByAgentKey = new Map<string, LakesideCrewMember>();
  const crewByTaskKey = new Map<string, LakesideCrewMember[]>();
  for (const item of allCrew) {
    crewByAgentKey.set(item.key, item);
    const tKey = `${item.nodeId}:${item.taskId}`;
    const list = crewByTaskKey.get(tKey) ?? [];
    list.push(item);
    crewByTaskKey.set(tKey, list);
  }

  const projectChannelByKey = new Map<string, GroupChannelSummary>();
  for (const channel of channels) {
    if (channel.deletedAt || !isProjectGroupChannel(channel) || isArchivedProjectChannel(channel)) continue;
    const target = resolveProjectChannelTarget(channel);
    if (!target) continue;
    projectChannelByKey.set(`${normalizePeerId(target.nodeId)}:${target.taskId}`, channel);
  }

  const entries: HomeRecentProjectItem[] = [];
  const seenKeys = new Set<string>();
  const excludedProjectKeys = new Set<string>();

  const resolveCrewForProject = (
    nodeId: string,
    taskId: string,
    channel: GroupChannelSummary | undefined,
    task?: WorkbenchTask,
  ): LakesideCrewMember[] => {
    const picked = new Map<string, LakesideCrewMember>();

    // Priority 1: project group participants
    if (channel) {
      for (const participant of channel.participants) {
        if (participant.kind === 'user') continue;
        const pNode = normalizePeerId(participant.nodeId);
        const pAgentId =
          participant.agentId?.trim()
          || (participant.key.startsWith('agent:') ? participant.key.split(':')[2]?.trim() || null : null);
        const lookupKey = pAgentId ? `${pNode}:agent:${pAgentId}` : `${pNode}:${participant.taskId || taskId}:${participant.sessionId || ''}`;
        const existing = crewByAgentKey.get(lookupKey);
        if (existing) {
          picked.set(existing.key, existing);
          continue;
        }
        const authMeta = lookupAuthoritativeAgentMeta(
          { nodeId: pNode, agentId: pAgentId, taskId: participant.taskId, sessionId: participant.sessionId },
          agentAvatarIndex,
        );
        if (authMeta?.status === 'archived') continue;
        const avatarId = lookupAuthoritativeAvatarPokemonId(
          { nodeId: pNode, agentId: pAgentId, taskId: participant.taskId, sessionId: participant.sessionId },
          agentAvatarIndex,
        );
        const liveMatch = members.find(
          (m) =>
            normalizePeerId(m.nodeId) === pNode
            && ((pAgentId && (m as GroupMemberRecord & { agentId?: string | null }).agentId === pAgentId)
              || (participant.sessionId && m.sessionId === participant.sessionId)),
        );
        const displayName = authMeta?.name?.trim() || participant.label?.trim() || pAgentId || taskId;
        const pTaskId = liveMatch?.taskId || participant.taskId || taskId;
        const pSessionId = liveMatch?.sessionId || authMeta?.sessionId || participant.sessionId || null;
        const pokemon = getPokemonAvatarForTask(pTaskId, pNode, displayName, pSessionId, avatarId);
        const formMeta = resolveCrewFormMeta(pokemon.id);
        const memberKey = pAgentId ? `${pNode}:agent:${pAgentId}` : `${pNode}:${pTaskId}:${pSessionId || displayName}`;
        picked.set(memberKey, {
          key: memberKey,
          agentId: pAgentId,
          nodeId: pNode,
          nodeName: liveMatch?.nodeName || participant.nodeName || pNode,
          taskId: pTaskId,
          taskTitle: liveMatch?.taskTitle || participant.taskTitle || displayName,
          sessionId: pSessionId,
          displayName,
          pokemonId: pokemon.id,
          pokemonSrc: pokemon.src,
          easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
          isShiny: formMeta.isShiny,
          formName: formMeta.formName,
          busy: Boolean(liveMatch?.alive && liveMatch?.busy),
          alive: Boolean(liveMatch?.alive),
          isOwner: participant.kind === 'owner' || pTaskId === COORDINATOR_TASK_ID,
          isFloating: FLOATING_POKEMON_IDS.has(
            getBasePokemonIdForFormId(pokemon.id) ?? pokemon.id,
          ),
        });
      }
    }

    // Priority 2: task assignee agent if channel had no structured participants
    if (picked.size === 0 && task?.assigneeAgentId) {
      const mNode = normalizePeerId(task.assigneeNodeId ?? nodeId);
      const key = `${mNode}:agent:${task.assigneeAgentId}`;
      const existing = crewByAgentKey.get(key);
      if (existing) picked.set(existing.key, existing);
    }

    // Priority 3: members associated directly with this taskId
    if (picked.size === 0) {
      for (const item of crewByTaskKey.get(`${nodeId}:${taskId}`) ?? []) {
        picked.set(item.key, item);
      }
    }

    const sorted = [...picked.values()].sort((a, b) => {
      if (a.busy !== b.busy) return a.busy ? -1 : 1;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });

    return arrangeCrewBusyCentered(sorted, MAX_LAKESIDE_CREW);
  };

  for (const task of tasks) {
    const nodeId = normalizePeerId(task.nodeId);
    const key = `${nodeId}:${task.id}`;
    if (task.status === 'done' || task.status === 'archived') {
      excludedProjectKeys.add(key);
      continue;
    }
    if (task.id === COORDINATOR_TASK_ID || task.parentId) continue;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const channel = projectChannelByKey.get(key);
    const updatedAt =
      toTimestampMs(channel?.lastMessageAt) > toTimestampMs(task.updatedAt)
        ? channel?.lastMessageAt ?? null
        : task.updatedAt ?? channel?.updatedAt ?? null;
    const crew = resolveCrewForProject(nodeId, task.id, channel, task);
    entries.push({
      key,
      taskId: task.id,
      nodeId,
      title: task.title || task.id,
      updatedAt,
      relativeTimeLabel: formatHomeRelativeTime(updatedAt, nowMs),
      channelId: channel?.id ?? null,
      memberKeys: crew.map((c) => c.key),
      crew,
    });
  }

  // Include active project channels whose tasks weren't in `tasks` (e.g. remote-only or unloaded snapshot)
  for (const [key, channel] of projectChannelByKey.entries()) {
    if (seenKeys.has(key) || excludedProjectKeys.has(key)) continue;
    const target = resolveProjectChannelTarget(channel);
    if (!target || target.taskId === COORDINATOR_TASK_ID) continue;
    seenKeys.add(key);
    const nodeId = normalizePeerId(target.nodeId);
    const updatedAt = channel.lastMessageAt ?? channel.updatedAt ?? null;
    const crew = resolveCrewForProject(nodeId, target.taskId, channel);
    entries.push({
      key,
      taskId: target.taskId,
      nodeId,
      title: channel.title.replace(/\s*·\s*项目群$/, '').trim() || target.taskId,
      updatedAt,
      relativeTimeLabel: formatHomeRelativeTime(updatedAt, nowMs),
      channelId: channel.id,
      memberKeys: crew.map((c) => c.key),
      crew,
    });
  }

  return entries
    .sort((a, b) => toTimestampMs(b.updatedAt) - toTimestampMs(a.updatedAt))
    .slice(0, maxProjects);
}

/**
 * Ranks unread channels strictly by `待拍板 (needsUserAttention) > @我 (user:global / all) > 普通未读`,
 * returning the highest-priority destination channel and badge count.
 */
export function computeHomeUnreadSummary(params: {
  channels: readonly GroupChannelSummary[];
  messagesByChannel: Record<string, readonly GroupMessage[]>;
  totalUnreadCount?: number;
}): HomeUnreadSummary {
  const { channels, messagesByChannel, totalUnreadCount } = params;

  let attentionCount = 0;
  let mentionCount = 0;
  let computedUnread = 0;

  type Candidate = {
    channelId: string;
    priority: number; // 3 = attention, 2 = @me, 1 = unread
    unread: number;
    lastAtMs: number;
  };
  const candidates: Candidate[] = [];

  for (const channel of channels) {
    if (channel.deletedAt || channel.hidden || isArchivedProjectChannel(channel)) continue;
    const unread = Math.max(0, channel.unreadCount || 0);
    if (unread <= 0) continue;
    computedUnread += unread;

    const msgs = messagesByChannel[channel.id] ?? [];
    // Inspect strictly the actual unread tail (never bleed into already-read history, never truncate at 25).
    const recentSlice = unread > 0 ? msgs.slice(-unread) : [];
    const hasAttention = recentSlice.some((m) => Boolean(m.needsUserAttention));
    const hasMentionMe = recentSlice.some(
      (m) =>
        m.senderType !== 'user'
        && Array.isArray(m.mentions)
        && m.mentions.some((id) => id === 'user:global' || id === 'all'),
    );

    if (hasAttention) attentionCount += 1;
    if (hasMentionMe) mentionCount += 1;

    candidates.push({
      channelId: channel.id,
      priority: hasAttention ? 3 : hasMentionMe ? 2 : 1,
      unread,
      lastAtMs: toTimestampMs(channel.lastMessageAt ?? channel.updatedAt),
    });
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return b.lastAtMs - a.lastAtMs;
  });

  const effectiveTotal = Math.max(computedUnread, Math.max(0, totalUnreadCount ?? 0));
  const top = candidates[0] ?? null;

  if (attentionCount > 0) {
    return {
      totalUnread: effectiveTotal,
      attentionCount,
      mentionCount,
      topChannelId: top?.channelId ?? null,
      label: '查看未读',
      badgeCount: effectiveTotal,
    };
  }
  return {
    totalUnread: effectiveTotal,
    attentionCount,
    mentionCount,
    topChannelId: top?.channelId ?? null,
    label: '查看未读',
    badgeCount: effectiveTotal,
  };
}

function resolveOnlineNodeToken(node: WorkbenchNodeInfo): string | null {
  const platform = (node.platform || '').toLowerCase();
  if (platform.includes('darwin') || platform.includes('mac')) return 'MAC';
  if (platform.includes('win')) return 'WIN';
  if (platform.includes('linux')) return 'LINUX';

  const combined = `${node.name || ''} ${node.displayName || ''} ${node.id || ''}`.toLowerCase();
  if (/mac|mbp|mba|darwin/i.test(combined)) return 'MAC';
  if (/win|desktop-/i.test(combined)) return 'WIN';
  if (/linux|ubuntu|debian|centos|arch|fedora|wsl/i.test(combined)) return 'LINUX';

  const primary = (node.displayName || node.name || '').trim();
  if (node.isLocal) {
    if (!primary || primary === '本机') return null;
    if (/^[A-Za-z0-9_-]{1,10}$/.test(primary)) return primary.toUpperCase();
    return 'LOCAL';
  }
  if (/^[A-Za-z0-9_-]{1,10}$/.test(primary)) return primary.toUpperCase();
  return 'NODE';
}

export function collectOnlineHomeNodeTokens(nodes: readonly WorkbenchNodeInfo[]): string[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const onlineNodes = nodes.filter((node) => node.isLocal || node.status === 'online');
  const tokens: string[] = [];
  for (const node of onlineNodes) {
    const token = resolveOnlineNodeToken(node);
    if (token && !tokens.includes(token)) {
      tokens.push(token);
    }
  }
  return tokens;
}
