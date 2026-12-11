import http from 'node:http';
import https from 'node:https';

import type { WorkbenchAgentsRepository } from '@/modules/database/index.js';
import {
  DEFAULT_USER_DISPLAY_NAME,
  formatDmChannelTitle,
  isCoordinatorAgentId,
  OWNER_TASK_ID,
} from '@/modules/group-chat/channel-addressing.js';
import { LOCAL_NODE_ID, type StoredRemoteNode } from '@/modules/nodes/index.js';
import type {
  GroupChannelParticipant,
  GroupChannelRecord,
  GroupChannelSummary,
  GroupMemberRecord,
  GroupMessageRecord,
} from '@/shared/types.js';

export const DEFAULT_REMOTE_AVATAR_CACHE_TTL_MS = 15_000;
const DEFAULT_REMOTE_AGENTS_FETCH_TIMEOUT_MS = 2_000;

export type RemoteAgentAvatarRecord = {
  id: string;
  name?: string | null;
  role?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
};

export type RemoteNodeAgentsFetcher = (
  node: StoredRemoteNode,
  options?: { timeoutMs?: number },
) => Promise<RemoteAgentAvatarRecord[] | null>;

export type AgentMetaEntry = {
  id: string;
  name: string | null;
  role: string | null;
  sessionId: string | null;
  avatarPokemonId: number | null;
};

export type AgentAvatarLookup = {
  byNodeAgentId: Map<string, AgentMetaEntry>;
  byNodeSessionId: Map<string, AgentMetaEntry>;
  byNodeTaskId: Map<string, AgentMetaEntry>;
};

export type RemoteAvatarCacheDependencies = {
  agentsRepository: Pick<WorkbenchAgentsRepository, 'listAgents'>;
  getNodeId: () => string;
  getSelfPeerId?: () => string | null | undefined;
  getSelfNodeAliases?: () => ReadonlySet<string> | ReadonlyArray<string> | null | undefined;
  resolveUserDisplayName: () => string;
  listRemoteNodes?: () => StoredRemoteNode[];
  fetchRemoteNodeAgents?: RemoteNodeAgentsFetcher;
  remoteAvatarCacheTtlMs?: number;
  /** Optional SQLite loader returning persisted offline remote avatar snapshots across restarts. */
  loadPersistedRemoteAvatars?: () => Record<string, RemoteAgentAvatarRecord[]>;
  /** Optional SQLite persister saving remote avatar snapshots so offline peers keep avatars after restart. */
  savePersistedRemoteAvatars?: (snapshots: Record<string, RemoteAgentAvatarRecord[]>) => void;
};

/** Validates a Pokémon ID within the 1..1025 National Dex range. */
export function normalizeValidPokemonId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1025
    ? value
    : null;
}

/** Fetches remote node `workbench_agents` avatar/name metadata over HTTP with `X-Node-Token`. */
export function fetchRemoteNodeAgentsOverHttp(
  node: StoredRemoteNode,
  options?: { timeoutMs?: number },
): Promise<RemoteAgentAvatarRecord[] | null> {
  const timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_REMOTE_AGENTS_FETCH_TIMEOUT_MS);
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(`${parsedBase.origin}${basePath}/api/agents?scope=local&includeArchived=true`);
    } catch {
      resolve(null);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': node.token,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if ((res.statusCode ?? 500) !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              agents?: Array<{
                id?: unknown;
                name?: unknown;
                role?: unknown;
                sessionId?: unknown;
                avatarPokemonId?: unknown;
              }>;
            };
            const rawList = Array.isArray(parsed.agents) ? parsed.agents : [];
            const records: RemoteAgentAvatarRecord[] = [];
            for (const item of rawList) {
              const id = typeof item?.id === 'string' ? item.id.trim() : '';
              if (!id) continue;
              records.push({
                id,
                name: typeof item.name === 'string' && item.name.trim()
                  ? item.name.trim()
                  : null,
                role: typeof item.role === 'string' && item.role.trim()
                  ? item.role.trim()
                  : null,
                sessionId: typeof item.sessionId === 'string' && item.sessionId.trim()
                  ? item.sessionId.trim()
                  : null,
                avatarPokemonId: normalizeValidPokemonId(item.avatarPokemonId),
              });
            }
            resolve(records);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Manages TTL-cached remote node Agent avatar/name metadata and hydrates channel participants
 * and chat messages with authoritative local + remote Agent identities.
 */
export function createRemoteAvatarCache(dependencies: RemoteAvatarCacheDependencies) {
  const {
    agentsRepository,
    getNodeId,
    getSelfPeerId,
    getSelfNodeAliases,
    resolveUserDisplayName,
    listRemoteNodes,
  } = dependencies;
  const fetchRemoteNodeAgents = dependencies.fetchRemoteNodeAgents ?? fetchRemoteNodeAgentsOverHttp;
  const remoteAvatarCacheTtlMs = dependencies.remoteAvatarCacheTtlMs ?? DEFAULT_REMOTE_AVATAR_CACHE_TTL_MS;

  const remoteAgentAvatarCache = new Map<string, { fetchedAt: number; records: RemoteAgentAvatarRecord[] }>();
  let inFlightRemoteAvatarRefresh: Promise<void> | null = null;
  let persistedSnapshotsHydrated = false;

  const hydrateFromPersistedSnapshots = (): void => {
    if (persistedSnapshotsHydrated) return;
    persistedSnapshotsHydrated = true;
    if (!dependencies.loadPersistedRemoteAvatars) return;
    try {
      const persisted = dependencies.loadPersistedRemoteAvatars();
      if (!persisted || typeof persisted !== 'object') return;
      for (const [rawNodeId, records] of Object.entries(persisted)) {
        if (!Array.isArray(records) || records.length === 0) continue;
        const keys = resolveRemoteCacheKeys(rawNodeId);
        const targetKeys = keys.length > 0 ? keys : [normalizeAvatarLookupNodeId(rawNodeId)].filter((k) => k !== LOCAL_NODE_ID);
        for (const key of targetKeys) {
          const existing = remoteAgentAvatarCache.get(key);
          if (existing && existing.records.length > 0) continue;
          // Seed with `fetchedAt: 0` so online peers still refresh on next check while offline peers stay hydrated immediately.
          remoteAgentAvatarCache.set(key, {
            fetchedAt: 0,
            records: records.map((item) => ({
              id: item.id,
              name: item.name ?? null,
              role: item.role ?? null,
              sessionId: item.sessionId ?? null,
              avatarPokemonId: normalizeValidPokemonId(item.avatarPokemonId),
            })),
          });
        }
      }
    } catch {
      // Non-fatal: isolated tests or pre-migration DBs fall back cleanly to live fetch.
    }
  };

  const persistRemoteAvatarSnapshots = (): void => {
    if (!dependencies.savePersistedRemoteAvatars) return;
    try {
      const snapshot: Record<string, RemoteAgentAvatarRecord[]> = {};
      for (const [nodeId, entry] of remoteAgentAvatarCache.entries()) {
        if (!nodeId || nodeId === LOCAL_NODE_ID || entry.records.length === 0) continue;
        snapshot[nodeId] = entry.records;
      }
      dependencies.savePersistedRemoteAvatars(snapshot);
    } catch {
      // Best-effort offline cache persistence.
    }
  };

  const isSelfAlias = (candidate: string): boolean => {
    const selfPeerId = getSelfPeerId?.()?.trim() || '';
    if (selfPeerId && candidate === selfPeerId) return true;
    const aliases = getSelfNodeAliases?.();
    if (!aliases) return false;
    if (aliases instanceof Set) return aliases.has(candidate);
    for (const alias of aliases) {
      if (alias.trim() === candidate) return true;
    }
    return false;
  };

  const normalizeAvatarLookupNodeId = (rawNodeId?: string | null): string => {
    const trimmed = rawNodeId?.trim() || '';
    const localNodeId = getNodeId();
    if (
      !trimmed
      || trimmed === LOCAL_NODE_ID
      || trimmed === 'hub'
      || trimmed === localNodeId
      || isSelfAlias(trimmed)
    ) {
      return LOCAL_NODE_ID;
    }
    return trimmed;
  };

  /** Returns all cache keys (`node.id` and `node.peerId`) representing the same remote node. */
  const resolveRemoteCacheKeys = (rawNodeId: string): string[] => {
    const canonical = normalizeAvatarLookupNodeId(rawNodeId);
    if (canonical === LOCAL_NODE_ID) return [];
    const keys = new Set<string>([canonical]);
    const nodes = listRemoteNodes?.() ?? [];
    for (const node of nodes) {
      const nodeId = node.id?.trim() || '';
      const peerId = node.peerId?.trim() || '';
      if (nodeId === canonical || (peerId && peerId === canonical)) {
        if (nodeId && nodeId !== LOCAL_NODE_ID) keys.add(nodeId);
        if (peerId && peerId !== LOCAL_NODE_ID) keys.add(peerId);
      }
    }
    return Array.from(keys);
  };

  const invalidateNode = (nodeId: string): void => {
    const keys = resolveRemoteCacheKeys(nodeId);
    for (const key of keys) {
      const existing = remoteAgentAvatarCache.get(key);
      if (!existing) continue;
      if (existing.records.length > 0) {
        remoteAgentAvatarCache.set(key, {
          fetchedAt: 0,
          records: existing.records,
        });
      } else {
        remoteAgentAvatarCache.delete(key);
      }
    }
  };

  const upsertRemoteAgentAvatarCacheRecord = (
    nodeId: string,
    record: RemoteAgentAvatarRecord,
  ): void => {
    hydrateFromPersistedSnapshots();
    const keys = resolveRemoteCacheKeys(nodeId);
    if (keys.length === 0) return;
    const cleanId = record.id.trim();
    if (!cleanId) return;
    const cleanName = record.name?.trim() || null;
    const cleanRole = record.role?.trim() || null;
    const cleanSessionId = record.sessionId?.trim() || null;
    for (const key of keys) {
      const existing = remoteAgentAvatarCache.get(key);
      const records = existing ? [...existing.records] : [];
      const idx = records.findIndex(
        (item) =>
          item.id === cleanId
          || (cleanSessionId && item.sessionId?.trim().toLowerCase() === cleanSessionId.toLowerCase()),
      );
      const nextRecord: RemoteAgentAvatarRecord = {
        id: cleanId,
        name: cleanName ?? (idx >= 0 ? records[idx]?.name ?? null : null),
        role: cleanRole ?? (idx >= 0 ? records[idx]?.role ?? null : null),
        sessionId: cleanSessionId ?? (idx >= 0 ? records[idx]?.sessionId ?? null : null),
        avatarPokemonId: record.avatarPokemonId ?? (idx >= 0 ? records[idx]?.avatarPokemonId ?? null : null),
      };
      if (idx >= 0) {
        records[idx] = nextRecord;
      } else {
        records.push(nextRecord);
      }
      remoteAgentAvatarCache.set(key, {
        fetchedAt: existing?.fetchedAt ?? Date.now(),
        records,
      });
    }
    persistRemoteAvatarSnapshots();
  };

  const recordRemoteMembersIntoAvatarCache = (
    nodeId: string,
    remoteMembers: readonly GroupMemberRecord[],
  ): void => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(nodeId);
    if (canonicalNodeId === LOCAL_NODE_ID) return;
    for (const member of remoteMembers) {
      const avatarId = normalizeValidPokemonId(
        (member as GroupMemberRecord & { avatarPokemonId?: number | null }).avatarPokemonId,
      );
      const id = member.agentId?.trim() || member.taskId?.trim();
      if (!id) continue;
      const memberDisplayName = member.sessionLabel?.trim() || '';
      const authoritativeName = memberDisplayName && memberDisplayName !== id ? memberDisplayName : null;
      if (avatarId === null && !authoritativeName && member.role !== 'owner' && !member.agentId?.trim()) continue;
      upsertRemoteAgentAvatarCacheRecord(canonicalNodeId, {
        id,
        name: authoritativeName,
        role: member.role === 'owner' ? '总控' : undefined,
        sessionId: member.sessionId?.trim() || null,
        avatarPokemonId: avatarId,
      });
    }
  };

  const recordChannelParticipantAvatarsIntoCache = (
    sourceNodeId: string,
    participants: readonly GroupChannelParticipant[],
  ): void => {
    if (!sourceNodeId || sourceNodeId === LOCAL_NODE_ID) return;
    for (const p of participants) {
      if (p.kind === 'user') continue;
      if (p.nodeId !== sourceNodeId) continue;
      const cleanId = p.agentId?.trim() || p.taskId?.trim() || '';
      if (!cleanId) continue;
      const avatarId = normalizeValidPokemonId(p.avatarPokemonId);
      const rawLabel = p.label?.trim() || '';
      // Avoid clobbering an already-cached human-readable name with a raw agentId fallback.
      const meaningfulName = rawLabel && rawLabel !== cleanId ? rawLabel : null;
      if (avatarId === null && !meaningfulName && !p.sessionId?.trim() && p.kind !== 'owner') continue;
      upsertRemoteAgentAvatarCacheRecord(sourceNodeId, {
        id: cleanId,
        name: meaningfulName,
        role: p.kind === 'owner' || p.taskId === OWNER_TASK_ID ? '总控' : undefined,
        sessionId: p.sessionId?.trim() || null,
        avatarPokemonId: avatarId,
      });
    }
  };

  const refreshRemoteAgentAvatars = async (
    options?: { force?: boolean; timeoutMs?: number },
  ): Promise<void> => {
    hydrateFromPersistedSnapshots();
    if (!listRemoteNodes) return;
    const remoteNodes = listRemoteNodes().filter((node) => node.id && node.id !== LOCAL_NODE_ID);
    if (remoteNodes.length === 0) return;

    const now = Date.now();
    const force = Boolean(options?.force);
    const nodesToRefresh = remoteNodes.filter((node) => {
      if (force) return true;
      const cached = remoteAgentAvatarCache.get(node.id);
      return !cached || now - cached.fetchedAt >= remoteAvatarCacheTtlMs;
    });
    if (nodesToRefresh.length === 0) return;

    if (inFlightRemoteAvatarRefresh && !force) {
      await inFlightRemoteAvatarRefresh;
      return;
    }

    const run = (async () => {
      await Promise.allSettled(
        nodesToRefresh.map(async (node) => {
          const fetched = await fetchRemoteNodeAgents(node, { timeoutMs: options?.timeoutMs });
          const fetchedAt = Date.now();
          const keys = resolveRemoteCacheKeys(node.id);
          const targetKeys = keys.length > 0 ? keys : [node.id];
          if (fetched !== null) {
            for (const key of targetKeys) {
              remoteAgentAvatarCache.set(key, { fetchedAt, records: fetched });
            }
            persistRemoteAvatarSnapshots();
          } else {
            // Preserve previously known non-empty avatars as stale (`fetchedAt: 0`) so transient
            // offline blips never drop avatars, while NEVER locking empty offline failures for 15s.
            for (const key of targetKeys) {
              const previous = remoteAgentAvatarCache.get(key);
              if (previous && previous.records.length > 0) {
                remoteAgentAvatarCache.set(key, {
                  fetchedAt: 0,
                  records: previous.records,
                });
              } else {
                remoteAgentAvatarCache.delete(key);
              }
            }
          }
        }),
      );
    })();

    inFlightRemoteAvatarRefresh = run;
    try {
      await run;
    } finally {
      if (inFlightRemoteAvatarRefresh === run) {
        inFlightRemoteAvatarRefresh = null;
      }
    }
  };

  const indexAgentRecordsIntoLookup = (
    nodeId: string,
    records: ReadonlyArray<{
      id: string;
      name?: string | null;
      role?: string | null;
      sessionId?: string | null;
      avatarPokemonId?: number | null;
    }>,
    lookup: AgentAvatarLookup,
  ): void => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(nodeId);
    for (const agent of records) {
      const cleanId = agent.id?.trim();
      if (!cleanId) continue;
      const cleanSessionRaw = agent.sessionId?.trim() || null;
      const cleanRole = agent.role?.trim() || null;
      const entry: AgentMetaEntry = {
        id: cleanId,
        name: agent.name?.trim() || null,
        role: cleanRole,
        sessionId: cleanSessionRaw,
        avatarPokemonId: normalizeValidPokemonId(agent.avatarPokemonId),
      };
      lookup.byNodeAgentId.set(`${canonicalNodeId}:${cleanId}`, entry);
      const cleanSessionLower = cleanSessionRaw?.toLowerCase();
      if (cleanSessionLower) {
        lookup.byNodeSessionId.set(`${canonicalNodeId}:${cleanSessionLower}`, entry);
      }
      const taskKey = `${canonicalNodeId}:${cleanId}`;
      if (!lookup.byNodeTaskId.has(taskKey)) {
        lookup.byNodeTaskId.set(taskKey, entry);
      }
      if (
        isCoordinatorAgentId(cleanId, { role: cleanRole, nodeId: canonicalNodeId })
        && !lookup.byNodeTaskId.has(`${canonicalNodeId}:${OWNER_TASK_ID}`)
      ) {
        lookup.byNodeTaskId.set(`${canonicalNodeId}:${OWNER_TASK_ID}`, entry);
      }
    }
  };

  const buildAgentAvatarLookup = (): AgentAvatarLookup => {
    hydrateFromPersistedSnapshots();
    const lookup: AgentAvatarLookup = {
      byNodeAgentId: new Map<string, AgentMetaEntry>(),
      byNodeSessionId: new Map<string, AgentMetaEntry>(),
      byNodeTaskId: new Map<string, AgentMetaEntry>(),
    };
    try {
      const agents = agentsRepository.listAgents({ includeArchived: true });
      indexAgentRecordsIntoLookup(LOCAL_NODE_ID, agents, lookup);
    } catch {
      // Isolated group-chat unit tests may not initialize `workbench_agents`.
    }
    for (const [remoteNodeId, entry] of remoteAgentAvatarCache.entries()) {
      indexAgentRecordsIntoLookup(remoteNodeId, entry.records, lookup);
      for (const aliasKey of resolveRemoteCacheKeys(remoteNodeId)) {
        if (aliasKey !== remoteNodeId) {
          indexAgentRecordsIntoLookup(aliasKey, entry.records, lookup);
        }
      }
    }
    return lookup;
  };

  const resolveAgentMeta = (
    target: {
      nodeId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      taskId?: string | null;
    },
    lookup: AgentAvatarLookup,
  ): AgentMetaEntry | undefined => {
    const canonicalNodeId = normalizeAvatarLookupNodeId(target.nodeId);
    const agentId = target.agentId?.trim();
    if (agentId) {
      const entry = lookup.byNodeAgentId.get(`${canonicalNodeId}:${agentId}`);
      if (entry) return entry;
    }
    const sessionId = target.sessionId?.trim().toLowerCase();
    if (sessionId) {
      const entry = lookup.byNodeSessionId.get(`${canonicalNodeId}:${sessionId}`);
      if (entry) return entry;
    }
    if (!agentId) {
      const taskId = target.taskId?.trim();
      if (taskId) {
        const entry = lookup.byNodeTaskId.get(`${canonicalNodeId}:${taskId}`);
        if (entry) return entry;
      }
    }
    return undefined;
  };

  const resolveAgentAvatarPokemonId = (
    target: {
      nodeId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      taskId?: string | null;
    },
    lookup: AgentAvatarLookup,
  ): number | null | undefined => {
    const entry = resolveAgentMeta(target, lookup);
    return entry ? entry.avatarPokemonId : undefined;
  };

  const hydrateChannelParticipantAvatars = <T extends GroupChannelRecord>(
    channel: T,
    lookup: AgentAvatarLookup,
  ): T => {
    let changed = false;
    const userDisplayName = resolveUserDisplayName();
    const participants = channel.participants.map((participant) => {
      if (participant.kind === 'user') {
        if (participant.label === userDisplayName) return participant;
        changed = true;
        return {
          ...participant,
          label: userDisplayName,
        };
      }
      const meta = resolveAgentMeta(
        {
          nodeId: participant.nodeId,
          agentId: participant.agentId,
          sessionId: participant.sessionId,
          taskId: participant.taskId,
        },
        lookup,
      );
      if (!meta) return participant;

      const nextAvatar =
        meta.avatarPokemonId !== null
          ? meta.avatarPokemonId
          : (normalizeValidPokemonId(participant.avatarPokemonId) ?? null);
      const nextAgentId = !participant.agentId?.trim() && meta.id
        ? meta.id
        : participant.agentId;
      const nextSessionId =
        meta.sessionId && (!participant.sessionId?.trim() || participant.key.startsWith('agent:'))
          ? meta.sessionId
          : participant.sessionId;
      const authoritativeName = meta.name?.trim() || '';
      const nextLabel = authoritativeName || participant.label;
      const nextSessionLabel = authoritativeName || participant.sessionLabel;

      if (
        nextAvatar === participant.avatarPokemonId
        && nextAgentId === participant.agentId
        && nextSessionId === participant.sessionId
        && nextLabel === participant.label
        && nextSessionLabel === participant.sessionLabel
      ) {
        return participant;
      }
      changed = true;
      return {
        ...participant,
        avatarPokemonId: nextAvatar,
        ...(nextAgentId !== undefined ? { agentId: nextAgentId } : {}),
        ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
        ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        ...(nextSessionLabel !== undefined ? { sessionLabel: nextSessionLabel } : {}),
      };
    });

    // Dynamically synthesize DM titles from authoritative participant labels so stale static titles
    // like `我 ↔ 星期五 · high` never linger after user or agent renames.
    let nextTitle = channel.title;
    if (channel.kind === 'dm' && participants.length >= 2) {
      const synthesizedTitle = formatDmChannelTitle(participants);
      if (synthesizedTitle && synthesizedTitle !== channel.title) {
        nextTitle = synthesizedTitle;
        changed = true;
      }
    }

    if ('lastSenderName' in channel) {
      const summary = channel as T & GroupChannelSummary;
      let nextLastSenderName = summary.lastSenderName;
      if (summary.lastSenderType === 'user') {
        if (userDisplayName) {
          nextLastSenderName = userDisplayName;
        }
      } else if (summary.lastSenderType === 'member' || summary.lastSenderType === 'owner') {
        const lastSenderMeta = resolveAgentMeta(
          {
            nodeId: summary.lastSenderNodeId,
            agentId: summary.lastSenderAgentId,
            sessionId: summary.lastSenderSessionId,
            taskId: summary.lastSenderType === 'owner' ? OWNER_TASK_ID : summary.lastSenderTaskId,
          },
          lookup,
        );
        const authoritativeLastSenderName = lastSenderMeta?.name?.trim() || '';
        if (authoritativeLastSenderName) {
          nextLastSenderName = authoritativeLastSenderName;
        }
      } else if (
        !summary.lastSenderType
        && summary.lastSenderName === DEFAULT_USER_DISPLAY_NAME
        && userDisplayName !== DEFAULT_USER_DISPLAY_NAME
      ) {
        nextLastSenderName = userDisplayName;
      }
      if (nextLastSenderName !== summary.lastSenderName) {
        changed = true;
      }
      return changed
        ? ({ ...channel, title: nextTitle, participants, lastSenderName: nextLastSenderName } as T)
        : channel;
    }

    return changed ? ({ ...channel, title: nextTitle, participants } as T) : channel;
  };

  const hydrateMessageAvatar = (
    message: GroupMessageRecord,
    lookup: AgentAvatarLookup,
  ): GroupMessageRecord => {
    if (message.senderType === 'user') {
      const userDisplayName = resolveUserDisplayName();
      if (userDisplayName && message.senderName !== userDisplayName) {
        return {
          ...message,
          senderName: userDisplayName,
        };
      }
      return message;
    }
    if (message.senderType !== 'member' && message.senderType !== 'owner') {
      return message;
    }
    const meta = resolveAgentMeta(
      {
        nodeId: message.nodeId,
        agentId: message.agentId,
        sessionId: message.sessionId,
        taskId: message.senderType === 'owner' ? OWNER_TASK_ID : message.taskId,
      },
      lookup,
    );
    if (!meta) {
      return message;
    }
    const validId = normalizeValidPokemonId(meta.avatarPokemonId);
    const authoritativeName = meta.name?.trim() || '';
    const nextSenderName =
      (message.senderType === 'member' || message.senderType === 'owner') && authoritativeName
        ? authoritativeName
        : message.senderName;
    if (validId === null && nextSenderName === message.senderName) {
      return message;
    }
    return {
      ...message,
      ...(nextSenderName !== message.senderName ? { senderName: nextSenderName } : {}),
      ...(validId !== null ? { avatarPokemonId: validId } : {}),
    } as GroupMessageRecord;
  };

  return {
    normalizeAvatarLookupNodeId,
    invalidateNode,
    upsertRemoteAgentAvatarCacheRecord,
    recordRemoteMembersIntoAvatarCache,
    recordChannelParticipantAvatarsIntoCache,
    refreshRemoteAgentAvatars,
    buildAgentAvatarLookup,
    resolveAgentMeta,
    resolveAgentAvatarPokemonId,
    hydrateChannelParticipantAvatars,
    hydrateMessageAvatar,
  };
}

export type RemoteAvatarCache = ReturnType<typeof createRemoteAvatarCache>;
