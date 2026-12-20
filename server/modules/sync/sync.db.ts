import crypto from 'node:crypto';

import type { Database } from 'better-sqlite3';

import {
  buildMessageSortKey,
  type ReplicatedAgentRecord,
  type ReplicatedNodeRecord,
  type ReplicatedReadCursorRecord,
  type ReplicatedSubtaskRecord,
  type ReplicatedTaskMemberRecord,
  type ReplicatedTaskRecord,
  type SyncBlobRecord,
  type SyncBlobStatus,
  type SyncDomain,
  type SyncOpRecord,
  type SyncOpType,
  type SyncWatermarkEntry,
} from '@shared/sync-contract.js';
import { getConnection } from '@/modules/database/index.js';

const INSTANCE_EPOCH_CONFIG_KEY = 'sync_instance_epoch';
const LOCAL_CHANGE_SEQ_CONFIG_KEY = 'sync_local_change_seq';
const BLOB_READY_LOG_CONFIG_KEY = 'sync_blob_ready_log';
const MAX_BLOB_READY_LOG_ENTRIES = 200;

type BlobReadyLogEntry = {
  seq: number;
  sha256: string;
  channelIds: string[];
};

export type SyncReplicatedAgentRecord = ReplicatedAgentRecord & {
  serviceTier: string | null;
};

export type ApplySyncOpsOptions = {
  isReplay: boolean;
  /** Optional callback to register missing sha256 blobs discovered in applied message attachments. */
  onMissingBlobs?: (entries: Array<{ sha256: string; mimeType?: string; channelId: string }>) => void;
};

export type ApplySyncOpsResult = {
  appliedOps: SyncOpRecord[];
  effectiveOps: SyncOpRecord[];
  skippedDuplicateCount: number;
  skippedStaleCount: number;
  localChangeSeq: number;
  changedDomains: SyncDomain[];
  changedChannels: string[];
  missingBlobs: Array<{ sha256: string; mimeType?: string; channelId: string }>;
};

function parseJsonArray<T = unknown>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function asNonEmptyString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function asNullableInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : null;
}

/** SQLite repository for FRIDAY v3.0.0 sync_ops, sync_watermarks, replicated_* mirrors, and sync_blobs. */
export function createSyncRepository(resolveDb: () => Database = getConnection) {
  function getOrCreateInstanceEpoch(): string {
    const db = resolveDb();
    const row = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(INSTANCE_EPOCH_CONFIG_KEY) as { value: string } | undefined;
    if (row?.value?.trim()) {
      return row.value.trim();
    }
    const epoch = crypto.randomBytes(6).toString('hex');
    db.prepare('INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)').run(
      INSTANCE_EPOCH_CONFIG_KEY,
      epoch,
    );
    const persisted = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(INSTANCE_EPOCH_CONFIG_KEY) as { value: string } | undefined;
    return persisted?.value?.trim() || epoch;
  }

  function getLocalChangeSeq(): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(LOCAL_CHANGE_SEQ_CONFIG_KEY) as { value: string } | undefined;
    const fromConfig = row ? Number.parseInt(row.value, 10) : 0;
    const maxRow = db
      .prepare('SELECT COALESCE(MAX(local_change_seq), 0) AS max_seq FROM sync_ops')
      .get() as { max_seq: number } | undefined;
    const fromOps = maxRow?.max_seq ?? 0;
    return Math.max(Number.isFinite(fromConfig) ? fromConfig : 0, fromOps);
  }

  function setLocalChangeSeq(db: Database, seq: number): void {
    db.prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(LOCAL_CHANGE_SEQ_CONFIG_KEY, String(seq));
  }

  function bumpLocalChangeSeq(): number {
    const db = resolveDb();
    const next = getLocalChangeSeq() + 1;
    setLocalChangeSeq(db, next);
    return next;
  }

  function getMaxOriginSeq(originPeerId: string, originEpoch: string): number {
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(origin_seq), 0) AS max_seq
         FROM sync_ops
         WHERE origin_peer_id = ? AND origin_epoch = ?`,
      )
      .get(originPeerId, originEpoch) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  function getMaxHlc(): string | null {
    const db = resolveDb();
    const row = db
      .prepare('SELECT MAX(hlc) AS max_hlc FROM sync_ops')
      .get() as { max_hlc: string | null } | undefined;
    return row?.max_hlc ?? null;
  }

  function getWatermarks(): SyncWatermarkEntry[] {
    const db = resolveDb();
    const rows = db
      .prepare(
        `SELECT origin_peer_id, origin_epoch, last_seq
         FROM sync_watermarks
         ORDER BY origin_peer_id ASC, origin_epoch ASC`,
      )
      .all() as Array<{ origin_peer_id: string; origin_epoch: string; last_seq: number }>;
    return rows.map((row) => ({
      originPeerId: row.origin_peer_id,
      originEpoch: row.origin_epoch,
      lastSeq: row.last_seq,
    }));
  }

  function advanceContiguousWatermark(
    db: Database,
    originPeerId: string,
    originEpoch: string,
  ): number {
    const existing = db
      .prepare(
        `SELECT last_seq FROM sync_watermarks WHERE origin_peer_id = ? AND origin_epoch = ?`,
      )
      .get(originPeerId, originEpoch) as { last_seq: number } | undefined;
    let cursor = existing?.last_seq ?? 0;
    const seqRows = db
      .prepare(
        `SELECT origin_seq
         FROM sync_ops
         WHERE origin_peer_id = ? AND origin_epoch = ? AND origin_seq > ?
         ORDER BY origin_seq ASC`,
      )
      .all(originPeerId, originEpoch, cursor) as Array<{ origin_seq: number }>;
    for (const row of seqRows) {
      if (row.origin_seq === cursor + 1) {
        cursor = row.origin_seq;
      } else if (row.origin_seq > cursor + 1) {
        break;
      }
    }
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO sync_watermarks (origin_peer_id, origin_epoch, last_seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(origin_peer_id, origin_epoch) DO UPDATE SET
         last_seq = MAX(sync_watermarks.last_seq, excluded.last_seq),
         updated_at = excluded.updated_at`,
    ).run(originPeerId, originEpoch, cursor, nowIso);
    return cursor;
  }

  function getOpsMissingForPeer(
    peerWatermarks: readonly SyncWatermarkEntry[],
    options: { limit?: number; excludeOriginPeerId?: string } = {},
  ): SyncOpRecord[] {
    const db = resolveDb();
    const limit = Math.max(1, Math.min(options.limit ?? 500, 2000));
    const peerMap = new Map<string, number>();
    for (const wm of peerWatermarks) {
      const key = `${wm.originPeerId}\0${wm.originEpoch}`;
      const prev = peerMap.get(key) ?? 0;
      if (wm.lastSeq > prev) {
        peerMap.set(key, wm.lastSeq);
      }
    }

    const localOrigins = db
      .prepare(
        `SELECT DISTINCT origin_peer_id, origin_epoch
         FROM sync_ops
         ORDER BY origin_peer_id ASC, origin_epoch ASC`,
      )
      .all() as Array<{ origin_peer_id: string; origin_epoch: string }>;

    const collected: SyncOpRecord[] = [];
    for (const origin of localOrigins) {
      if (options.excludeOriginPeerId && origin.origin_peer_id === options.excludeOriginPeerId) {
        continue;
      }
      const remaining = limit - collected.length;
      if (remaining <= 0) break;
      const peerLastSeq = peerMap.get(`${origin.origin_peer_id}\0${origin.origin_epoch}`) ?? 0;
      const rows = db
        .prepare(
          `SELECT origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq
           FROM sync_ops
           WHERE origin_peer_id = ? AND origin_epoch = ? AND origin_seq > ?
           ORDER BY origin_seq ASC
           LIMIT ?`,
        )
        .all(origin.origin_peer_id, origin.origin_epoch, peerLastSeq, remaining) as Array<{
          origin_peer_id: string;
          origin_epoch: string;
          origin_seq: number;
          hlc: string;
          domain: SyncDomain;
          entity_key: string;
          op_type: SyncOpType;
          payload_json: string;
          local_change_seq: number;
        }>;
      for (const row of rows) {
        collected.push({
          originPeerId: row.origin_peer_id,
          originEpoch: row.origin_epoch,
          originSeq: row.origin_seq,
          hlc: row.hlc,
          domain: row.domain,
          entityKey: row.entity_key,
          opType: row.op_type,
          payload: parseJsonObject(row.payload_json),
          localChangeSeq: row.local_change_seq,
        });
      }
    }
    return collected;
  }

  function getChangesSince(
    sinceSeq: number,
    options: { limit?: number } = {},
  ): {
    latestSeq: number;
    sinceSeq: number;
    domains: SyncDomain[];
    changedChannels: string[];
    ops: SyncOpRecord[];
  } {
    const db = resolveDb();
    const safeSince = Math.max(0, Math.floor(sinceSeq));
    const limit = Math.max(1, Math.min(options.limit ?? 500, 2000));
    const latestSeq = getLocalChangeSeq();
    const rows = db
      .prepare(
        `SELECT origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq
         FROM sync_ops
         WHERE local_change_seq > ?
         ORDER BY local_change_seq ASC, hlc ASC
         LIMIT ?`,
      )
      .all(safeSince, limit) as Array<{
        origin_peer_id: string;
        origin_epoch: string;
        origin_seq: number;
        hlc: string;
        domain: SyncDomain;
        entity_key: string;
        op_type: SyncOpType;
        payload_json: string;
        local_change_seq: number;
      }>;

    const domainSet = new Set<SyncDomain>();
    const channelSet = new Set<string>();
    const ops: SyncOpRecord[] = [];
    for (const row of rows) {
      const payload = parseJsonObject(row.payload_json);
      domainSet.add(row.domain);
      const ch = asNullableString(payload.channelId);
      if (ch) channelSet.add(ch);
      ops.push({
        originPeerId: row.origin_peer_id,
        originEpoch: row.origin_epoch,
        originSeq: row.origin_seq,
        hlc: row.hlc,
        domain: row.domain,
        entityKey: row.entity_key,
        opType: row.op_type,
        payload,
        localChangeSeq: row.local_change_seq,
      });
    }

    // Merge local blob-ready events recorded since `safeSince` so reconnecting clients
    // calling `GET /api/sync/changes?sinceSeq=X` observe downloaded blobs & their affected channels.
    const blobLog = readBlobReadyLog(db);
    for (const entry of blobLog) {
      if (entry.seq > safeSince) {
        domainSet.add('blob');
        domainSet.add('message');
        for (const ch of entry.channelIds) {
          channelSet.add(ch);
        }
      }
    }
    return {
      latestSeq,
      sinceSeq: safeSince,
      domains: Array.from(domainSet),
      changedChannels: Array.from(channelSet),
      ops,
    };
  }

  // ---- Next revision helpers for single-owner mutations ----

  function getNextNodeRev(peerId: string): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT rev FROM replicated_nodes WHERE peer_id = ?')
      .get(peerId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  function getNextAgentRev(ownerPeerId: string, agentId: string): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT rev FROM replicated_agents WHERE owner_peer_id = ? AND agent_id = ?')
      .get(ownerPeerId, agentId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  function getNextTaskRev(ownerPeerId: string, taskId: string): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT rev FROM replicated_tasks WHERE owner_peer_id = ? AND task_id = ?')
      .get(ownerPeerId, taskId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  function getNextSubtaskRev(ownerPeerId: string, subtaskId: string): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT rev FROM replicated_subtasks WHERE owner_peer_id = ? AND subtask_id = ?')
      .get(ownerPeerId, subtaskId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  function getNextTaskMemberRev(
    projectOwnerPeerId: string,
    projectId: string,
    agentOwnerPeerId: string,
    agentId: string,
  ): number {
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT rev FROM replicated_task_members
         WHERE project_owner_peer_id = ? AND project_id = ? AND agent_owner_peer_id = ? AND agent_id = ?`,
      )
      .get(projectOwnerPeerId, projectId, agentOwnerPeerId, agentId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  function getNextChannelRev(channelId: string): number {
    const db = resolveDb();
    const row = db
      .prepare('SELECT rev FROM group_channels WHERE id = ?')
      .get(channelId) as { rev: number } | undefined;
    return (row?.rev ?? 0) + 1;
  }

  // ---- Mirror mutation helpers (executed strictly inside applySyncOpsTransaction) ----

  function applyNodeOp(db: Database, op: SyncOpRecord): boolean {
    const p = op.payload;
    const peerId = asNonEmptyString(p.peerId, op.entityKey);
    if (!peerId) return false;
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare('SELECT rev FROM replicated_nodes WHERE peer_id = ?')
      .get(peerId) as { rev: number } | undefined;
    if (existing && existing.rev >= rev) {
      return false;
    }
    const displayName = asNonEmptyString(p.displayName, peerId);
    const platform = asNonEmptyString(p.platform, '');
    db.prepare(
      `INSERT INTO replicated_nodes (peer_id, display_name, platform, rev, updated_hlc)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(peer_id) DO UPDATE SET
         display_name = excluded.display_name,
         platform = excluded.platform,
         rev = excluded.rev,
         updated_hlc = excluded.updated_hlc`,
    ).run(peerId, displayName, platform, rev, op.hlc);
    return true;
  }

  function applyAgentOp(db: Database, op: SyncOpRecord): boolean {
    const p = op.payload;
    const ownerPeerId = asNonEmptyString(p.ownerPeerId, op.originPeerId);
    const agentId = asNonEmptyString(p.agentId);
    if (!ownerPeerId || !agentId) return false;
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare('SELECT rev, model, reasoning_effort, service_tier FROM replicated_agents WHERE owner_peer_id = ? AND agent_id = ?')
      .get(ownerPeerId, agentId) as
      | { rev: number; model: string | null; reasoning_effort: string | null; service_tier: string | null }
      | undefined;
    if (existing && existing.rev >= rev) {
      return false;
    }
    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    const deletedAt = isDelete ? asNonEmptyString(p.deletedAt, new Date().toISOString()) : null;
    if (isDelete && existing) {
      db.prepare(
        `UPDATE replicated_agents
         SET deleted_at = ?, rev = ?, updated_hlc = ?
         WHERE owner_peer_id = ? AND agent_id = ?`,
      ).run(deletedAt, rev, op.hlc, ownerPeerId, agentId);
      return true;
    }
    const name = asNonEmptyString(p.name, agentId);
    const isCoordinator = p.isCoordinator === true;
    const avatarPokemonId = asNullableInt(p.avatarPokemonId);
    const level = Math.max(1, asInt(p.level, 1));
    const exp = Math.max(0, asInt(p.exp, 0));
    const totalTokens = Math.max(0, asInt(p.totalTokens, 0));
    const everstone = p.everstone === true || p.everstone === 1 ? 1 : 0;
    const status = p.status === 'archived' ? 'archived' : 'active';
    const boundSessionId = asNullableString(p.boundSessionId);
    const provider = asNonEmptyString(p.provider, 'agy');
    // Backwards-compatible with legacy peers (e.g. v3.5.13..v3.5.21) that omit `model` / `reasoningEffort` / `serviceTier`:
    // preserve existing column values on update (NULL on new insert), while honoring explicit string or null.
    const hasModelField = Object.prototype.hasOwnProperty.call(p, 'model') && p.model !== undefined;
    const hasReasoningEffortField =
      Object.prototype.hasOwnProperty.call(p, 'reasoningEffort') && p.reasoningEffort !== undefined;
    const hasServiceTierField =
      Object.prototype.hasOwnProperty.call(p, 'serviceTier') && p.serviceTier !== undefined;
    const model = hasModelField ? asNullableString(p.model) : (existing?.model ?? null);
    const reasoningEffort = hasReasoningEffortField
      ? asNullableString(p.reasoningEffort)
      : (existing?.reasoning_effort ?? null);
    const serviceTier = hasServiceTierField
      ? asNullableString(p.serviceTier)
      : (existing?.service_tier ?? null);
    db.prepare(
      `INSERT INTO replicated_agents (
         owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id, level, exp, total_tokens,
         everstone, status, bound_session_id, provider, model, reasoning_effort, service_tier, rev, deleted_at, updated_hlc
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_peer_id, agent_id) DO UPDATE SET
         name = excluded.name,
         is_coordinator = excluded.is_coordinator,
         avatar_pokemon_id = excluded.avatar_pokemon_id,
         level = excluded.level,
         exp = excluded.exp,
         total_tokens = excluded.total_tokens,
         everstone = excluded.everstone,
         status = excluded.status,
         bound_session_id = excluded.bound_session_id,
         provider = excluded.provider,
         model = excluded.model,
         reasoning_effort = excluded.reasoning_effort,
         service_tier = excluded.service_tier,
         rev = excluded.rev,
         deleted_at = excluded.deleted_at,
         updated_hlc = excluded.updated_hlc`,
    ).run(
      ownerPeerId,
      agentId,
      name,
      isCoordinator ? 1 : 0,
      avatarPokemonId,
      level,
      exp,
      totalTokens,
      everstone,
      status,
      boundSessionId,
      provider,
      model,
      reasoningEffort,
      serviceTier,
      rev,
      deletedAt,
      op.hlc,
    );
    return true;
  }

  function applyTaskOp(db: Database, op: SyncOpRecord): { changed: boolean; channelId?: string } {
    const p = op.payload;
    const ownerPeerId = asNonEmptyString(p.ownerPeerId, op.originPeerId);
    const taskId = asNonEmptyString(p.taskId);
    if (!ownerPeerId || !taskId) return { changed: false };
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare('SELECT rev, channel_id, deleted_at FROM replicated_tasks WHERE owner_peer_id = ? AND task_id = ?')
      .get(ownerPeerId, taskId) as { rev: number; channel_id: string | null; deleted_at: string | null } | undefined;
    if (existing && existing.rev >= rev) {
      return { changed: false };
    }
    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    const deletedAt = isDelete ? asNonEmptyString(p.deletedAt, new Date().toISOString()) : null;
    if (isDelete && existing) {
      const deletedChannelId = asNullableString(p.channelId) ?? existing.channel_id ?? null;
      db.prepare(
        `UPDATE replicated_tasks
         SET deleted_at = ?, rev = ?, updated_hlc = ?
         WHERE owner_peer_id = ? AND task_id = ?`,
      ).run(deletedAt, rev, op.hlc, ownerPeerId, taskId);
      return { changed: true, ...(deletedChannelId ? { channelId: deletedChannelId } : {}) };
    }
    const liveExistingChannelId = existing && !existing.deleted_at ? existing.channel_id : null;
    const channelId = 'channelId' in p ? asNullableString(p.channelId) : liveExistingChannelId;
    const title = asNonEmptyString(p.title, taskId);
    const status = asNonEmptyString(p.status, 'in_progress');
    const priority = asNonEmptyString(p.priority, 'medium');
    const sortOrder = asInt(p.sortOrder, 0);
    const description = typeof p.description === 'string' ? p.description : '';
    const avatar = asNullableString(p.avatar);
    const avatarPokemonId = asNullableInt(p.avatarPokemonId);
    const reposJson = JSON.stringify(Array.isArray(p.repos) ? p.repos : []);
    const assigneePeerId = asNullableString(p.assigneePeerId);
    const assigneeAgentId = asNullableString(p.assigneeAgentId);
    db.prepare(
      `INSERT INTO replicated_tasks (
         owner_peer_id, task_id, title, status, priority, sort_order, description,
         avatar, avatar_pokemon_id, channel_id, repos_json, assignee_peer_id, assignee_agent_id,
         rev, deleted_at, updated_hlc
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_peer_id, task_id) DO UPDATE SET
         title = excluded.title,
         status = excluded.status,
         priority = excluded.priority,
         sort_order = excluded.sort_order,
         description = excluded.description,
         avatar = excluded.avatar,
         avatar_pokemon_id = excluded.avatar_pokemon_id,
         channel_id = excluded.channel_id,
         repos_json = excluded.repos_json,
         assignee_peer_id = excluded.assignee_peer_id,
         assignee_agent_id = excluded.assignee_agent_id,
         rev = excluded.rev,
         deleted_at = excluded.deleted_at,
         updated_hlc = excluded.updated_hlc`,
    ).run(
      ownerPeerId,
      taskId,
      title,
      status,
      priority,
      sortOrder,
      description,
      avatar,
      avatarPokemonId,
      channelId,
      reposJson,
      assigneePeerId,
      assigneeAgentId,
      rev,
      deletedAt,
      op.hlc,
    );
    return { changed: true, ...(channelId ? { channelId } : {}) };
  }

  function applySubtaskOp(db: Database, op: SyncOpRecord): boolean {
    const p = op.payload;
    const ownerPeerId = asNonEmptyString(p.ownerPeerId, op.originPeerId);
    const subtaskId = asNonEmptyString(p.subtaskId);
    if (!ownerPeerId || !subtaskId) return false;
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare('SELECT rev FROM replicated_subtasks WHERE owner_peer_id = ? AND subtask_id = ?')
      .get(ownerPeerId, subtaskId) as { rev: number } | undefined;
    if (existing && existing.rev >= rev) {
      return false;
    }
    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    const deletedAt = isDelete ? asNonEmptyString(p.deletedAt, new Date().toISOString()) : null;
    if (isDelete && existing) {
      db.prepare(
        `UPDATE replicated_subtasks
         SET deleted_at = ?, rev = ?, updated_hlc = ?
         WHERE owner_peer_id = ? AND subtask_id = ?`,
      ).run(deletedAt, rev, op.hlc, ownerPeerId, subtaskId);
      return true;
    }
    const parentTaskId = asNonEmptyString(p.parentTaskId);
    const title = asNonEmptyString(p.title, subtaskId);
    const status = asNonEmptyString(p.status, 'todo');
    const priority = asNonEmptyString(p.priority, 'medium');
    const sortOrder = asInt(p.sortOrder, 0);
    const description = typeof p.description === 'string' ? p.description : '';
    const assigneePeerId = asNullableString(p.assigneePeerId);
    const assigneeAgentId = asNullableString(p.assigneeAgentId);
    db.prepare(
      `INSERT INTO replicated_subtasks (
         owner_peer_id, subtask_id, parent_task_id, title, status, priority, sort_order,
         description, assignee_peer_id, assignee_agent_id, rev, deleted_at, updated_hlc
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_peer_id, subtask_id) DO UPDATE SET
         parent_task_id = excluded.parent_task_id,
         title = excluded.title,
         status = excluded.status,
         priority = excluded.priority,
         sort_order = excluded.sort_order,
         description = excluded.description,
         assignee_peer_id = excluded.assignee_peer_id,
         assignee_agent_id = excluded.assignee_agent_id,
         rev = excluded.rev,
         deleted_at = excluded.deleted_at,
         updated_hlc = excluded.updated_hlc`,
    ).run(
      ownerPeerId,
      subtaskId,
      parentTaskId,
      title,
      status,
      priority,
      sortOrder,
      description,
      assigneePeerId,
      assigneeAgentId,
      rev,
      deletedAt,
      op.hlc,
    );
    return true;
  }

  function applyTaskMemberOp(db: Database, op: SyncOpRecord): boolean {
    const p = op.payload;
    const projectOwnerPeerId = asNonEmptyString(p.projectOwnerPeerId, op.originPeerId);
    const projectId = asNonEmptyString(p.projectId);
    const agentOwnerPeerId = asNonEmptyString(p.agentOwnerPeerId);
    const agentId = asNonEmptyString(p.agentId);
    if (!projectOwnerPeerId || !projectId || !agentOwnerPeerId || !agentId) return false;
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare(
        `SELECT rev FROM replicated_task_members
         WHERE project_owner_peer_id = ? AND project_id = ? AND agent_owner_peer_id = ? AND agent_id = ?`,
      )
      .get(projectOwnerPeerId, projectId, agentOwnerPeerId, agentId) as { rev: number } | undefined;
    if (existing && existing.rev >= rev) {
      return false;
    }
    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    const deletedAt = isDelete ? asNonEmptyString(p.deletedAt, new Date().toISOString()) : null;
    const memberRole = asNonEmptyString(p.memberRole, 'member');
    const joinedAt = asNonEmptyString(p.joinedAt, new Date().toISOString());
    const unboundAt = asNullableString(p.unboundAt);
    db.prepare(
      `INSERT INTO replicated_task_members (
         project_owner_peer_id, project_id, agent_owner_peer_id, agent_id,
         member_role, joined_at, unbound_at, rev, deleted_at, updated_hlc
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_owner_peer_id, project_id, agent_owner_peer_id, agent_id) DO UPDATE SET
         member_role = excluded.member_role,
         joined_at = excluded.joined_at,
         unbound_at = excluded.unbound_at,
         rev = excluded.rev,
         deleted_at = excluded.deleted_at,
         updated_hlc = excluded.updated_hlc`,
    ).run(
      projectOwnerPeerId,
      projectId,
      agentOwnerPeerId,
      agentId,
      memberRole,
      joinedAt,
      unboundAt,
      rev,
      deletedAt,
      op.hlc,
    );
    return true;
  }

  const autoWakeColumnsCache = new WeakMap<Database, boolean>();
  const messageDeletedAtColumnsCache = new WeakMap<Database, boolean>();

  function ensureGroupMessagesDeletedAtColumn(db: Database): boolean {
    if (messageDeletedAtColumnsCache.get(db) === true) return true;
    try {
      const columns = db.prepare('PRAGMA table_info(group_messages)').all() as Array<{ name: string }>;
      if (columns.length === 0) return false;
      if (!columns.some((col) => col.name === 'deleted_at')) {
        db.exec('ALTER TABLE group_messages ADD COLUMN deleted_at TEXT');
      }
      messageDeletedAtColumnsCache.set(db, true);
      return true;
    } catch {
      return false;
    }
  }

  function hasAutoWakePauseColumns(db: Database): boolean {
    if (autoWakeColumnsCache.get(db) === true) return true;
    try {
      const columns = db.prepare('PRAGMA table_info(group_channels)').all() as Array<{ name: string }>;
      const names = new Set(columns.map((col) => col.name));
      const hasBoth = names.has('auto_wake_paused_at') && names.has('auto_wake_pause_reason');
      if (hasBoth) {
        autoWakeColumnsCache.set(db, true);
      }
      return hasBoth;
    } catch {
      return false;
    }
  }

  /**
   * Strips ephemeral `sessionId` from persisted `group_channels.participants_json` payloads
   * (FRIDAY v3.1.0 Red Line 9) before writing incoming channel/message sync ops to SQLite.
   */
  function sanitizeChannelParticipantsForPersistence(raw: unknown): unknown[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return entry;
      }
      if (!('sessionId' in entry)) {
        return entry;
      }
      const { sessionId: _stripped, ...rest } = entry as Record<string, unknown>;
      return rest;
    });
  }

  function applyChannelOp(db: Database, op: SyncOpRecord): { changed: boolean; channelId?: string } {
    const p = op.payload;
    const channelId = asNonEmptyString(p.id, asNonEmptyString(p.channelId, op.entityKey));
    if (!channelId) return { changed: false };
    const rev = Math.max(1, asInt(p.rev, 1));
    const existing = db
      .prepare('SELECT rev FROM group_channels WHERE id = ?')
      .get(channelId) as { rev: number } | undefined;
    if (existing && existing.rev >= rev) {
      return { changed: false };
    }
    const kind = p.kind === 'dm' ? 'dm' : 'group';
    const title = asNonEmptyString(p.title, channelId);
    const hasAvatarField = 'avatar' in p;
    const avatar = hasAvatarField ? asNullableString(p.avatar) : null;
    const hasAutoWakePausedAtField = 'autoWakePausedAt' in p;
    const autoWakePausedAt = hasAutoWakePausedAtField ? asNullableString(p.autoWakePausedAt) : null;
    const hasAutoWakePauseReasonField = 'autoWakePauseReason' in p;
    const autoWakePauseReason = hasAutoWakePauseReasonField ? asNullableString(p.autoWakePauseReason) : null;
    const projectNodeId = asNullableString(p.projectNodeId);
    const projectId = asNullableString(p.projectId);
    const projectStatus = asNullableString(p.projectStatus);
    const participantsJson = JSON.stringify(sanitizeChannelParticipantsForPersistence(p.participants));
    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    const deletedAt = isDelete ? asNonEmptyString(p.deletedAt, new Date().toISOString()) : null;
    const nowIso = new Date().toISOString();
    const createdAt = asNonEmptyString(p.createdAt, nowIso);
    const updatedAt = asNonEmptyString(p.updatedAt, nowIso);
    if (hasAutoWakePauseColumns(db)) {
      db.prepare(
        `INSERT INTO group_channels (
           id, kind, title, avatar, project_node_id, project_id, project_status,
           participants_json, rev, deleted_at, updated_hlc, hidden,
           auto_wake_paused_at, auto_wake_pause_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           avatar = CASE WHEN ? = 1 THEN excluded.avatar ELSE group_channels.avatar END,
           project_node_id = COALESCE(excluded.project_node_id, group_channels.project_node_id),
           project_id = COALESCE(excluded.project_id, group_channels.project_id),
           project_status = COALESCE(excluded.project_status, group_channels.project_status),
           participants_json = CASE
             WHEN excluded.participants_json = '[]' AND group_channels.participants_json != '[]'
               THEN group_channels.participants_json
             ELSE excluded.participants_json
           END,
           rev = excluded.rev,
           deleted_at = excluded.deleted_at,
           updated_hlc = excluded.updated_hlc,
           auto_wake_paused_at = CASE WHEN ? = 1 THEN excluded.auto_wake_paused_at ELSE group_channels.auto_wake_paused_at END,
           auto_wake_pause_reason = CASE WHEN ? = 1 THEN excluded.auto_wake_pause_reason ELSE group_channels.auto_wake_pause_reason END,
           updated_at = excluded.updated_at`,
      ).run(
        channelId,
        kind,
        title,
        avatar,
        projectNodeId,
        projectId,
        projectStatus,
        participantsJson,
        rev,
        deletedAt,
        op.hlc,
        autoWakePausedAt,
        autoWakePauseReason,
        createdAt,
        updatedAt,
        hasAvatarField ? 1 : 0,
        hasAutoWakePausedAtField ? 1 : 0,
        hasAutoWakePauseReasonField ? 1 : 0,
      );
    } else {
      db.prepare(
        `INSERT INTO group_channels (
           id, kind, title, avatar, project_node_id, project_id, project_status,
           participants_json, rev, deleted_at, updated_hlc, hidden, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           avatar = CASE WHEN ? = 1 THEN excluded.avatar ELSE group_channels.avatar END,
           project_node_id = COALESCE(excluded.project_node_id, group_channels.project_node_id),
           project_id = COALESCE(excluded.project_id, group_channels.project_id),
           project_status = COALESCE(excluded.project_status, group_channels.project_status),
           participants_json = CASE
             WHEN excluded.participants_json = '[]' AND group_channels.participants_json != '[]'
               THEN group_channels.participants_json
             ELSE excluded.participants_json
           END,
           rev = excluded.rev,
           deleted_at = excluded.deleted_at,
           updated_hlc = excluded.updated_hlc,
           updated_at = excluded.updated_at`,
      ).run(
        channelId,
        kind,
        title,
        avatar,
        projectNodeId,
        projectId,
        projectStatus,
        participantsJson,
        rev,
        deletedAt,
        op.hlc,
        createdAt,
        updatedAt,
        hasAvatarField ? 1 : 0,
      );
    }
    return { changed: true, channelId };
  }

  function applyMessageOp(
    db: Database,
    op: SyncOpRecord,
    isReplay: boolean,
  ): {
    changed: boolean;
    /** True when an existing msg_uid row was deterministically updated to a smaller sort_key (never re-wakes PTYs). */
    isConflictUpdate?: boolean;
    channelId?: string;
    missingBlobs: Array<{ sha256: string; mimeType?: string; channelId: string }>;
  } {
    const p = op.payload;
    const msgUid = asNonEmptyString(p.msgUid, op.entityKey);
    const channelId = asNonEmptyString(p.channelId, 'group');
    if (!msgUid || !channelId) return { changed: false, missingBlobs: [] };

    ensureGroupMessagesDeletedAtColumn(db);

    const sortKey = asNonEmptyString(p.sortKey, buildMessageSortKey(op.hlc, op.originEpoch, op.originSeq));
    const existing = db
      .prepare('SELECT id, channel_id, sort_key, deleted_at FROM group_messages WHERE msg_uid = ? LIMIT 1')
      .get(msgUid) as { id: number; channel_id: string | null; sort_key: string; deleted_at: string | null } | undefined;

    const isDelete = op.opType === 'delete' || Boolean(p.deletedAt);
    if (isDelete) {
      const deletedAt = asNonEmptyString(p.deletedAt, new Date().toISOString());
      if (existing) {
        if (existing.deleted_at) {
          return { changed: false, missingBlobs: [] };
        }
        db.prepare('UPDATE group_messages SET deleted_at = ? WHERE msg_uid = ?').run(deletedAt, msgUid);
        return {
          changed: true,
          channelId: existing.channel_id?.trim() || channelId,
          missingBlobs: [],
        };
      }
      // Tombstone-before-append: persist a soft-deleted placeholder row so out-of-order historical
      // sync replay of the original `append` op can NEVER resurrect this deleted message.
      db.prepare(
        `INSERT OR IGNORE INTO group_messages (
           msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name,
           kind, content, artifacts_json, attachments_json, mentions_json,
           needs_user_attention, created_at, deleted_at
         ) VALUES (?, ?, ?, 'system', '', ?, '', 'chat', '', '[]', '[]', '[]', 0, ?, ?)`,
      ).run(msgUid, sortKey, channelId, op.originPeerId, deletedAt, deletedAt);
      return {
        changed: true,
        channelId,
        missingBlobs: [],
      };
    }

    // Tombstone guard: once a message has been soft-deleted, never let a stale or replayed append resurrect it.
    if (existing?.deleted_at) {
      return { changed: false, missingBlobs: [] };
    }
    if (existing && existing.sort_key <= sortKey) {
      return { changed: false, missingBlobs: [] };
    }
    const isConflictUpdate = Boolean(existing);

    // Ensure channel exists (unconditional persistence even if archived or unknown yet).
    const channelRow = db
      .prepare('SELECT id, hidden FROM group_channels WHERE id = ?')
      .get(channelId) as { id: string; hidden: number } | undefined;
    const nowIso = new Date().toISOString();
    if (!channelRow) {
      const channelMeta = p.channel && typeof p.channel === 'object' ? (p.channel as Record<string, unknown>) : null;
      const inferredKind = channelId.startsWith('dm:') ? 'dm' : 'group';
      db.prepare(
        `INSERT OR IGNORE INTO group_channels (
           id, kind, title, avatar, project_node_id, project_id, project_status,
           participants_json, rev, deleted_at, updated_hlc, hidden, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
      ).run(
        channelId,
        channelMeta?.kind === 'dm' ? 'dm' : inferredKind,
        asNonEmptyString(channelMeta?.title, channelId),
        asNullableString(channelMeta?.avatar),
        asNullableString(channelMeta?.projectNodeId),
        asNullableString(channelMeta?.projectId),
        asNullableString(channelMeta?.projectStatus),
        JSON.stringify(sanitizeChannelParticipantsForPersistence(channelMeta?.participants)),
        Math.max(1, asInt(channelMeta?.rev, 1)),
        op.hlc,
        asNonEmptyString(channelMeta?.createdAt, nowIso),
        asNonEmptyString(p.createdAt, nowIso),
      );
    } else if (!isReplay && channelRow.hidden === 1) {
      // Auto-unhide hidden channel when a fresh live message arrives.
      db.prepare('UPDATE group_channels SET hidden = 0, updated_at = ? WHERE id = ?').run(nowIso, channelId);
    }

    const senderType =
      p.senderType === 'owner' || p.senderType === 'member' || p.senderType === 'user' || p.senderType === 'system'
        ? p.senderType
        : 'member';
    const senderName = asNonEmptyString(p.senderName, 'Unknown');
    const nodeId = asNonEmptyString(p.nodeId, op.originPeerId);
    const nodeName = typeof p.nodeName === 'string' ? p.nodeName : '';
    const taskId = asNullableString(p.taskId);
    const taskTitle = asNullableString(p.taskTitle);
    const agentId = asNullableString(p.agentId);
    const sessionId = asNullableString(p.sessionId);
    const provider = asNullableString(p.provider);
    const avatarPokemonId = asNullableInt(p.avatarPokemonId);
    const kind = p.kind === 'report' || p.kind === 'system_fallback' ? p.kind : 'chat';
    const background = asNullableString(p.background);
    const conclusion = asNullableString(p.conclusion);
    const content = typeof p.content === 'string' ? p.content : '';
    const artifactsJson = JSON.stringify(Array.isArray(p.artifacts) ? p.artifacts : []);
    const attachments = Array.isArray(p.attachments) ? p.attachments : [];
    const attachmentsJson = JSON.stringify(attachments);
    const mentionsJson = JSON.stringify(Array.isArray(p.mentions) ? p.mentions : []);
    const needsUserAttention = p.needsUserAttention === true || p.needsUserAttention === 1 ? 1 : 0;
    const createdAt = asNonEmptyString(p.createdAt, nowIso);

    // B31: Deterministic CRDT resolution on concurrent cross-node submissions sharing the same msg_uid —
    // lexicographically smaller sort_key wins across all peers and syncs node_id / metadata uniformly.
    const insertRes = db
      .prepare(
        `INSERT INTO group_messages (
           msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name,
           task_id, task_title, agent_id, session_id, provider, avatar_pokemon_id,
           kind, background, conclusion, content, artifacts_json, attachments_json,
           mentions_json, needs_user_attention, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(msg_uid) DO UPDATE SET
           sort_key = excluded.sort_key,
           channel_id = excluded.channel_id,
           sender_type = excluded.sender_type,
           sender_name = excluded.sender_name,
           node_id = excluded.node_id,
           node_name = excluded.node_name,
           task_id = excluded.task_id,
           task_title = excluded.task_title,
           agent_id = excluded.agent_id,
           session_id = excluded.session_id,
           provider = excluded.provider,
           avatar_pokemon_id = excluded.avatar_pokemon_id,
           kind = excluded.kind,
           background = excluded.background,
           conclusion = excluded.conclusion,
           content = excluded.content,
           artifacts_json = excluded.artifacts_json,
           attachments_json = excluded.attachments_json,
           mentions_json = excluded.mentions_json,
           needs_user_attention = excluded.needs_user_attention,
           created_at = excluded.created_at
         WHERE excluded.sort_key < group_messages.sort_key
           AND group_messages.deleted_at IS NULL`,
      )
      .run(
        msgUid,
        sortKey,
        channelId,
        senderType,
        senderName,
        nodeId,
        nodeName,
        taskId,
        taskTitle,
        agentId,
        sessionId,
        provider,
        avatarPokemonId,
        kind,
        background,
        conclusion,
        content,
        artifactsJson,
        attachmentsJson,
        mentionsJson,
        needsUserAttention,
        createdAt,
      );

    if (insertRes.changes === 0) {
      return { changed: false, missingBlobs: [] };
    }

    db.prepare('UPDATE group_channels SET updated_at = MAX(updated_at, ?) WHERE id = ?').run(createdAt, channelId);

    // Inspect attachments for SHA-256 blobs missing locally.
    const missingBlobs: Array<{ sha256: string; mimeType?: string; channelId: string }> = [];
    for (const rawAtt of attachments) {
      if (!rawAtt || typeof rawAtt !== 'object') continue;
      const att = rawAtt as Record<string, unknown>;
      const sha256 = asNullableString(att.sha256);
      if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) continue;
      const cleanHash = sha256.toLowerCase();
      const existingBlob = db
        .prepare('SELECT status, size_bytes, local_path FROM sync_blobs WHERE sha256 = ?')
        .get(cleanHash) as { status: SyncBlobStatus; size_bytes: number; local_path: string } | undefined;
      if (!existingBlob) {
        const mimeType = asNonEmptyString(att.mimeType, 'application/octet-stream');
        db.prepare(
          `INSERT OR IGNORE INTO sync_blobs (sha256, local_path, mime_type, size_bytes, status, updated_at)
           VALUES (?, '', ?, 0, 'missing', ?)`,
        ).run(cleanHash, mimeType, nowIso);
        missingBlobs.push({ sha256: cleanHash, mimeType, channelId });
      } else if (
        existingBlob.status === 'missing'
        || (existingBlob.status === 'ready' && (existingBlob.size_bytes <= 0 || !existingBlob.local_path))
      ) {
        if (existingBlob.status === 'ready') {
          db.prepare(
            `UPDATE sync_blobs
             SET status = 'missing', local_path = '', size_bytes = 0, updated_at = ?
             WHERE sha256 = ?`,
          ).run(nowIso, cleanHash);
        }
        missingBlobs.push({
          sha256: cleanHash,
          ...(asNullableString(att.mimeType) ? { mimeType: asNullableString(att.mimeType)! } : {}),
          channelId,
        });
      }
    }

    return { changed: true, isConflictUpdate, channelId, missingBlobs };
  }

  function applyReadCursorOp(db: Database, op: SyncOpRecord): { changed: boolean; channelId?: string } {
    const p = op.payload;
    const readerId = asNonEmptyString(p.readerId);
    const channelId = asNonEmptyString(p.channelId);
    const lastReadSortKey = asNonEmptyString(p.lastReadSortKey);
    if (!readerId || !channelId || !lastReadSortKey) return { changed: false };
    const existing = db
      .prepare(
        `SELECT last_read_sort_key FROM replicated_read_cursors
         WHERE reader_id = ? AND channel_id = ?`,
      )
      .get(readerId, channelId) as { last_read_sort_key: string } | undefined;
    // Multi-writer Max-CRDT: strictly monotonic lexicographical max on sort_key!
    if (existing && existing.last_read_sort_key >= lastReadSortKey) {
      return { changed: false };
    }
    db.prepare(
      `INSERT INTO replicated_read_cursors (reader_id, channel_id, last_read_sort_key, updated_hlc)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(reader_id, channel_id) DO UPDATE SET
         last_read_sort_key = CASE
           WHEN excluded.last_read_sort_key > replicated_read_cursors.last_read_sort_key
             THEN excluded.last_read_sort_key
           ELSE replicated_read_cursors.last_read_sort_key
         END,
         updated_hlc = excluded.updated_hlc`,
    ).run(readerId, channelId, lastReadSortKey, op.hlc);
    return { changed: true, channelId };
  }

  /**
   * Single atomic persistence entry point for ALL state mutations:
   * local writes, cross-node proxy write receipts, live `live_op`, and relay `sync_batch`.
   *
   * Strictly idempotent: duplicate `(originPeerId, originEpoch, originSeq)` or stale `rev`
   * NEVER increments `local_change_seq`.
   */
  function applySyncOpsTransaction(
    ops: readonly SyncOpRecord[],
    options: ApplySyncOpsOptions,
  ): ApplySyncOpsResult {
    const db = resolveDb();
    let skippedDuplicateCount = 0;
    let skippedStaleCount = 0;
    const appliedOps: SyncOpRecord[] = [];
    const effectiveOps: SyncOpRecord[] = [];
    const changedDomainSet = new Set<SyncDomain>();
    const changedChannelSet = new Set<string>();
    const missingBlobs: Array<{ sha256: string; mimeType?: string; channelId: string }> = [];
    let finalLocalChangeSeq = getLocalChangeSeq();

    if (ops.length === 0) {
      return {
        appliedOps,
        effectiveOps,
        skippedDuplicateCount: 0,
        skippedStaleCount: 0,
        localChangeSeq: finalLocalChangeSeq,
        changedDomains: [],
        changedChannels: [],
        missingBlobs: [],
      };
    }

    const tx = db.transaction(() => {
      let currentSeq = getLocalChangeSeq();
      const touchedOrigins = new Map<string, { originPeerId: string; originEpoch: string }>();

      const checkOpStmt = db.prepare(
        `SELECT 1 AS exists_flag FROM sync_ops
         WHERE origin_peer_id = ? AND origin_epoch = ? AND origin_seq = ? LIMIT 1`,
      );
      const insertOpStmt = db.prepare(
        `INSERT INTO sync_ops (
           origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const op of ops) {
        if (!op || !op.originPeerId || !op.originEpoch || !Number.isInteger(op.originSeq) || op.originSeq <= 0) {
          continue;
        }
        const alreadyExists = checkOpStmt.get(op.originPeerId, op.originEpoch, op.originSeq);
        if (alreadyExists) {
          skippedDuplicateCount += 1;
          continue;
        }

        let entityChanged = false;
        let suppressWakeupForConflict = false;
        let touchedChannelId: string | undefined;

        switch (op.domain) {
          case 'node':
            entityChanged = applyNodeOp(db, op);
            break;
          case 'agent':
            entityChanged = applyAgentOp(db, op);
            break;
          case 'task': {
            const res = applyTaskOp(db, op);
            entityChanged = res.changed;
            touchedChannelId = res.channelId;
            break;
          }
          case 'subtask':
            entityChanged = applySubtaskOp(db, op);
            break;
          case 'task_member':
            entityChanged = applyTaskMemberOp(db, op);
            break;
          case 'channel': {
            const res = applyChannelOp(db, op);
            entityChanged = res.changed;
            touchedChannelId = res.channelId;
            break;
          }
          case 'message': {
            const res = applyMessageOp(db, op, options.isReplay);
            entityChanged = res.changed;
            suppressWakeupForConflict = Boolean(res.isConflictUpdate);
            touchedChannelId = res.channelId;
            if (res.missingBlobs.length > 0) {
              missingBlobs.push(...res.missingBlobs);
            }
            break;
          }
          case 'read_cursor': {
            const res = applyReadCursorOp(db, op);
            entityChanged = res.changed;
            touchedChannelId = res.channelId;
            break;
          }
          case 'blob':
            entityChanged = true;
            break;
          default:
            entityChanged = false;
            break;
        }

        const assignedLocalSeq = entityChanged ? (currentSeq += 1) : 0;
        insertOpStmt.run(
          op.originPeerId,
          op.originEpoch,
          op.originSeq,
          op.hlc,
          op.domain,
          op.entityKey,
          op.opType,
          JSON.stringify(op.payload ?? {}),
          assignedLocalSeq,
        );

        touchedOrigins.set(`${op.originPeerId}\0${op.originEpoch}`, {
          originPeerId: op.originPeerId,
          originEpoch: op.originEpoch,
        });

        const storedOp: SyncOpRecord = {
          ...op,
          localChangeSeq: assignedLocalSeq,
        };
        appliedOps.push(storedOp);
        if (entityChanged) {
          if (!suppressWakeupForConflict) {
            effectiveOps.push(storedOp);
          }
          changedDomainSet.add(op.domain);
          if (touchedChannelId) {
            changedChannelSet.add(touchedChannelId);
          }
        } else {
          skippedStaleCount += 1;
        }
      }

      for (const origin of touchedOrigins.values()) {
        advanceContiguousWatermark(db, origin.originPeerId, origin.originEpoch);
      }

      if (currentSeq > finalLocalChangeSeq) {
        setLocalChangeSeq(db, currentSeq);
        finalLocalChangeSeq = currentSeq;
      }
    });

    tx();

    if (missingBlobs.length > 0) {
      options.onMissingBlobs?.(missingBlobs);
    }

    return {
      appliedOps,
      effectiveOps,
      skippedDuplicateCount,
      skippedStaleCount,
      localChangeSeq: finalLocalChangeSeq,
      changedDomains: Array.from(changedDomainSet),
      changedChannels: Array.from(changedChannelSet),
      missingBlobs,
    };
  }

  /**
   * Unpair cleanup: deletes all replicated mirror records owned by `peerId`, hides/clears its
   * owned channels, AND wipes its `sync_watermarks` + `sync_ops` so re-pairing 5 minutes later
   * re-pulls 100% of that peer's data cleanly instead of staying empty.
   */
  function purgeUnpairedPeer(peerId: string): {
    localChangeSeq: number;
    purgedPeerId: string;
  } {
    const cleanPeer = peerId.trim();
    const db = resolveDb();
    let nextSeq = getLocalChangeSeq();
    if (!cleanPeer) {
      return { localChangeSeq: nextSeq, purgedPeerId: '' };
    }

    const tx = db.transaction(() => {
      db.prepare('DELETE FROM replicated_nodes WHERE peer_id = ?').run(cleanPeer);
      db.prepare('DELETE FROM replicated_agents WHERE owner_peer_id = ?').run(cleanPeer);
      db.prepare('DELETE FROM replicated_tasks WHERE owner_peer_id = ?').run(cleanPeer);
      db.prepare('DELETE FROM replicated_subtasks WHERE owner_peer_id = ?').run(cleanPeer);
      db.prepare(
        `DELETE FROM replicated_task_members
         WHERE project_owner_peer_id = ? OR agent_owner_peer_id = ?`,
      ).run(cleanPeer, cleanPeer);

      // Hide/clean channels owned exclusively by the unpaired peer (project channels & DMs across agent/session/task keys + participants).
      const peerKeyNeedles = [
        `agent:${cleanPeer}:`,
        `session:${cleanPeer}:`,
        `task:${cleanPeer}:`,
      ];
      const allChannels = db
        .prepare('SELECT id, kind, project_node_id, participants_json FROM group_channels')
        .all() as Array<{
          id: string;
          kind: string;
          project_node_id: string | null;
          participants_json: string;
        }>;
      for (const ch of allChannels) {
        const isPeerProject = ch.project_node_id === cleanPeer;
        let isPeerDm = ch.kind === 'dm' && peerKeyNeedles.some((needle) => ch.id.includes(needle));
        if (!isPeerDm && ch.kind === 'dm' && ch.participants_json) {
          try {
            const participants = JSON.parse(ch.participants_json) as Array<{ kind?: string; nodeId?: string }>;
            if (
              Array.isArray(participants)
              && participants.some((p) => p && p.kind !== 'user' && p.nodeId?.trim() === cleanPeer)
            ) {
              isPeerDm = true;
            }
          } catch {
            // Ignore malformed participants_json.
          }
        }
        if (isPeerProject || isPeerDm) {
          db.prepare('DELETE FROM group_messages WHERE channel_id = ?').run(ch.id);
          db.prepare('DELETE FROM replicated_read_cursors WHERE channel_id = ?').run(ch.id);
          db.prepare('DELETE FROM group_channels WHERE id = ?').run(ch.id);
        }
      }

      // Critical: reset BOTH sync_watermarks and sync_ops for this origin_peer_id so re-pairing pulls everything fresh!
      db.prepare('DELETE FROM sync_watermarks WHERE origin_peer_id = ?').run(cleanPeer);
      db.prepare('DELETE FROM sync_ops WHERE origin_peer_id = ?').run(cleanPeer);

      nextSeq = getLocalChangeSeq() + 1;
      setLocalChangeSeq(db, nextSeq);
    });

    tx();
    return { localChangeSeq: nextSeq, purgedPeerId: cleanPeer };
  }

  // ---- Mirror Read Queries ----

  function listReplicatedNodes(): ReplicatedNodeRecord[] {
    const db = resolveDb();
    const rows = db
      .prepare('SELECT peer_id, display_name, platform, rev, updated_hlc FROM replicated_nodes ORDER BY peer_id ASC')
      .all() as Array<{
        peer_id: string;
        display_name: string;
        platform: string;
        rev: number;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      peerId: row.peer_id,
      displayName: row.display_name,
      platform: row.platform,
      rev: row.rev,
      updatedHlc: row.updated_hlc,
    }));
  }

  function getReplicatedNode(peerId: string): ReplicatedNodeRecord | null {
    const db = resolveDb();
    const row = db
      .prepare('SELECT peer_id, display_name, platform, rev, updated_hlc FROM replicated_nodes WHERE peer_id = ?')
      .get(peerId) as {
        peer_id: string;
        display_name: string;
        platform: string;
        rev: number;
        updated_hlc: string;
      } | undefined;
    if (!row) return null;
    return {
      peerId: row.peer_id,
      displayName: row.display_name,
      platform: row.platform,
      rev: row.rev,
      updatedHlc: row.updated_hlc,
    };
  }

  function listReplicatedAgents(options: {
    ownerPeerIds?: readonly string[];
    includeDeleted?: boolean;
    includeArchived?: boolean;
  } = {}): SyncReplicatedAgentRecord[] {
    const db = resolveDb();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options.includeDeleted) {
      clauses.push('deleted_at IS NULL');
    }
    if (!options.includeArchived) {
      clauses.push("status != 'archived'");
    }
    if (options.ownerPeerIds) {
      if (options.ownerPeerIds.length === 0) return [];
      clauses.push(`owner_peer_id IN (${options.ownerPeerIds.map(() => '?').join(', ')})`);
      params.push(...options.ownerPeerIds);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id, level, exp, total_tokens,
                everstone, status, bound_session_id, provider, model, reasoning_effort, service_tier, rev, deleted_at, updated_hlc
         FROM replicated_agents
         ${whereSql}
         ORDER BY owner_peer_id ASC, agent_id ASC`,
      )
      .all(...params) as Array<{
        owner_peer_id: string;
        agent_id: string;
        name: string;
        is_coordinator: number;
        avatar_pokemon_id: number | null;
        level: number;
        exp: number;
        total_tokens: number;
        everstone: number;
        status: 'active' | 'archived';
        bound_session_id: string | null;
        provider: string;
        model: string | null;
        reasoning_effort: string | null;
        service_tier: string | null;
        rev: number;
        deleted_at: string | null;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      ownerPeerId: row.owner_peer_id,
      agentId: row.agent_id,
      name: row.name,
      isCoordinator: row.is_coordinator === 1,
      avatarPokemonId: row.avatar_pokemon_id,
      level: row.level,
      exp: row.exp,
      totalTokens: row.total_tokens,
      everstone: row.everstone === 1,
      status: row.status,
      boundSessionId: row.bound_session_id,
      provider: row.provider,
      model: row.model ?? null,
      reasoningEffort: row.reasoning_effort ?? null,
      serviceTier: row.service_tier ?? null,
      rev: row.rev,
      deletedAt: row.deleted_at,
      updatedHlc: row.updated_hlc,
    }));
  }

  function getReplicatedAgent(ownerPeerId: string, agentId: string): SyncReplicatedAgentRecord | null {
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id, level, exp, total_tokens,
                everstone, status, bound_session_id, provider, model, reasoning_effort, service_tier, rev, deleted_at, updated_hlc
         FROM replicated_agents
         WHERE owner_peer_id = ? AND agent_id = ?`,
      )
      .get(ownerPeerId, agentId) as {
        owner_peer_id: string;
        agent_id: string;
        name: string;
        is_coordinator: number;
        avatar_pokemon_id: number | null;
        level: number;
        exp: number;
        total_tokens: number;
        everstone: number;
        status: 'active' | 'archived';
        bound_session_id: string | null;
        provider: string;
        model: string | null;
        reasoning_effort: string | null;
        service_tier: string | null;
        rev: number;
        deleted_at: string | null;
        updated_hlc: string;
      } | undefined;
    if (!row) return null;
    return {
      ownerPeerId: row.owner_peer_id,
      agentId: row.agent_id,
      name: row.name,
      isCoordinator: row.is_coordinator === 1,
      avatarPokemonId: row.avatar_pokemon_id,
      level: row.level,
      exp: row.exp,
      totalTokens: row.total_tokens,
      everstone: row.everstone === 1,
      status: row.status,
      boundSessionId: row.bound_session_id,
      provider: row.provider,
      model: row.model ?? null,
      reasoningEffort: row.reasoning_effort ?? null,
      serviceTier: row.service_tier ?? null,
      rev: row.rev,
      deletedAt: row.deleted_at,
      updatedHlc: row.updated_hlc,
    };
  }

  function listReplicatedTasks(options: {
    ownerPeerIds?: readonly string[];
    includeDeleted?: boolean;
    includeArchived?: boolean;
  } = {}): ReplicatedTaskRecord[] {
    const db = resolveDb();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options.includeDeleted) {
      clauses.push('deleted_at IS NULL');
    }
    if (!options.includeArchived) {
      clauses.push("status != 'archived'");
    }
    if (options.ownerPeerIds) {
      if (options.ownerPeerIds.length === 0) return [];
      clauses.push(`owner_peer_id IN (${options.ownerPeerIds.map(() => '?').join(', ')})`);
      params.push(...options.ownerPeerIds);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT owner_peer_id, task_id, title, status, priority, sort_order, description,
                avatar, avatar_pokemon_id, channel_id, repos_json, assignee_peer_id, assignee_agent_id,
                rev, deleted_at, updated_hlc
         FROM replicated_tasks
         ${whereSql}
         ORDER BY sort_order ASC, task_id ASC`,
      )
      .all(...params) as Array<{
        owner_peer_id: string;
        task_id: string;
        title: string;
        status: ReplicatedTaskRecord['status'];
        priority: ReplicatedTaskRecord['priority'];
        sort_order: number;
        description: string;
        avatar: string | null;
        avatar_pokemon_id: number | null;
        channel_id: string | null;
        repos_json: string;
        assignee_peer_id: string | null;
        assignee_agent_id: string | null;
        rev: number;
        deleted_at: string | null;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      ownerPeerId: row.owner_peer_id,
      taskId: row.task_id,
      title: row.title,
      status: row.status,
      priority: row.priority,
      sortOrder: row.sort_order,
      description: row.description,
      avatar: row.avatar,
      avatarPokemonId: row.avatar_pokemon_id,
      channelId: row.channel_id,
      repos: parseJsonArray<string>(row.repos_json),
      assigneePeerId: row.assignee_peer_id,
      assigneeAgentId: row.assignee_agent_id,
      rev: row.rev,
      deletedAt: row.deleted_at,
      updatedHlc: row.updated_hlc,
    }));
  }

  function listReplicatedSubtasks(options: {
    ownerPeerIds?: readonly string[];
    parentTaskId?: string;
    includeDeleted?: boolean;
  } = {}): ReplicatedSubtaskRecord[] {
    const db = resolveDb();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options.includeDeleted) {
      clauses.push('deleted_at IS NULL');
    }
    if (options.parentTaskId) {
      clauses.push('parent_task_id = ?');
      params.push(options.parentTaskId);
    }
    if (options.ownerPeerIds) {
      if (options.ownerPeerIds.length === 0) return [];
      clauses.push(`owner_peer_id IN (${options.ownerPeerIds.map(() => '?').join(', ')})`);
      params.push(...options.ownerPeerIds);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT owner_peer_id, subtask_id, parent_task_id, title, status, priority, sort_order,
                description, assignee_peer_id, assignee_agent_id, rev, deleted_at, updated_hlc
         FROM replicated_subtasks
         ${whereSql}
         ORDER BY sort_order ASC, subtask_id ASC`,
      )
      .all(...params) as Array<{
        owner_peer_id: string;
        subtask_id: string;
        parent_task_id: string;
        title: string;
        status: ReplicatedSubtaskRecord['status'];
        priority: ReplicatedSubtaskRecord['priority'];
        sort_order: number;
        description: string;
        assignee_peer_id: string | null;
        assignee_agent_id: string | null;
        rev: number;
        deleted_at: string | null;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      ownerPeerId: row.owner_peer_id,
      subtaskId: row.subtask_id,
      parentTaskId: row.parent_task_id,
      title: row.title,
      status: row.status,
      priority: row.priority,
      sortOrder: row.sort_order,
      description: row.description,
      assigneePeerId: row.assignee_peer_id,
      assigneeAgentId: row.assignee_agent_id,
      rev: row.rev,
      deletedAt: row.deleted_at,
      updatedHlc: row.updated_hlc,
    }));
  }

  function listReplicatedTaskMembers(options: {
    projectOwnerPeerId?: string;
    projectId?: string;
    agentOwnerPeerId?: string;
    agentId?: string;
    includeDeleted?: boolean;
    includeUnbound?: boolean;
  } = {}): ReplicatedTaskMemberRecord[] {
    const db = resolveDb();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!options.includeDeleted) {
      clauses.push('deleted_at IS NULL');
    }
    if (!options.includeUnbound) {
      clauses.push('unbound_at IS NULL');
    }
    if (options.projectOwnerPeerId) {
      clauses.push('project_owner_peer_id = ?');
      params.push(options.projectOwnerPeerId);
    }
    if (options.projectId) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    if (options.agentOwnerPeerId) {
      clauses.push('agent_owner_peer_id = ?');
      params.push(options.agentOwnerPeerId);
    }
    if (options.agentId) {
      clauses.push('agent_id = ?');
      params.push(options.agentId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT project_owner_peer_id, project_id, agent_owner_peer_id, agent_id,
                member_role, joined_at, unbound_at, rev, deleted_at, updated_hlc
         FROM replicated_task_members
         ${whereSql}
         ORDER BY joined_at ASC`,
      )
      .all(...params) as Array<{
        project_owner_peer_id: string;
        project_id: string;
        agent_owner_peer_id: string;
        agent_id: string;
        member_role: string;
        joined_at: string;
        unbound_at: string | null;
        rev: number;
        deleted_at: string | null;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      projectOwnerPeerId: row.project_owner_peer_id,
      projectId: row.project_id,
      agentOwnerPeerId: row.agent_owner_peer_id,
      agentId: row.agent_id,
      memberRole: row.member_role,
      joinedAt: row.joined_at,
      unboundAt: row.unbound_at,
      rev: row.rev,
      deletedAt: row.deleted_at,
      updatedHlc: row.updated_hlc,
    }));
  }

  function getReadCursor(readerId: string, channelId: string): ReplicatedReadCursorRecord | null {
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT reader_id, channel_id, last_read_sort_key, updated_hlc
         FROM replicated_read_cursors
         WHERE reader_id = ? AND channel_id = ?`,
      )
      .get(readerId, channelId) as {
        reader_id: string;
        channel_id: string;
        last_read_sort_key: string;
        updated_hlc: string;
      } | undefined;
    if (!row) return null;
    return {
      readerId: row.reader_id,
      channelId: row.channel_id,
      lastReadSortKey: row.last_read_sort_key,
      updatedHlc: row.updated_hlc,
    };
  }

  function listReadCursors(readerId: string): ReplicatedReadCursorRecord[] {
    const db = resolveDb();
    const rows = db
      .prepare(
        `SELECT reader_id, channel_id, last_read_sort_key, updated_hlc
         FROM replicated_read_cursors
         WHERE reader_id = ?`,
      )
      .all(readerId) as Array<{
        reader_id: string;
        channel_id: string;
        last_read_sort_key: string;
        updated_hlc: string;
      }>;
    return rows.map((row) => ({
      readerId: row.reader_id,
      channelId: row.channel_id,
      lastReadSortKey: row.last_read_sort_key,
      updatedHlc: row.updated_hlc,
    }));
  }

  // ---- Blob Table Operations ----

  function getBlob(sha256: string): SyncBlobRecord | null {
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT sha256, local_path, mime_type, size_bytes, status, updated_at
         FROM sync_blobs WHERE sha256 = ?`,
      )
      .get(sha256.toLowerCase()) as {
        sha256: string;
        local_path: string;
        mime_type: string;
        size_bytes: number;
        status: SyncBlobStatus;
        updated_at: string;
      } | undefined;
    if (!row) return null;
    return {
      sha256: row.sha256,
      localPath: row.local_path,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      status: row.status,
      updatedAt: row.updated_at,
    };
  }

  function upsertBlob(record: {
    sha256: string;
    localPath: string;
    mimeType: string;
    sizeBytes: number;
    status: SyncBlobStatus;
  }): SyncBlobRecord {
    const db = resolveDb();
    const hash = record.sha256.toLowerCase();
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO sync_blobs (sha256, local_path, mime_type, size_bytes, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sha256) DO UPDATE SET
         local_path = CASE WHEN excluded.local_path != '' THEN excluded.local_path ELSE sync_blobs.local_path END,
         mime_type = CASE WHEN excluded.mime_type != '' THEN excluded.mime_type ELSE sync_blobs.mime_type END,
         size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE sync_blobs.size_bytes END,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(hash, record.localPath, record.mimeType, record.sizeBytes, record.status, nowIso);
    return {
      sha256: hash,
      localPath: record.localPath,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      status: record.status,
      updatedAt: nowIso,
    };
  }

  function readBlobReadyLog(db: Database): BlobReadyLogEntry[] {
    const row = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(BLOB_READY_LOG_CONFIG_KEY) as { value: string } | undefined;
    if (!row?.value) return [];
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!Array.isArray(parsed)) return [];
      const entries: BlobReadyLogEntry[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? Math.floor(obj.seq) : 0;
        const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
        const channelIds = Array.isArray(obj.channelIds)
          ? obj.channelIds.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          : [];
        if (seq > 0 && sha256) {
          entries.push({ seq, sha256, channelIds });
        }
      }
      return entries;
    } catch {
      return [];
    }
  }

  function findChannelIdsForBlob(sha256: string): string[] {
    const clean = sha256.trim().toLowerCase();
    if (!clean) return [];
    const db = resolveDb();
    ensureGroupMessagesDeletedAtColumn(db);
    const rows = db
      .prepare('SELECT DISTINCT channel_id FROM group_messages WHERE attachments_json LIKE ? AND deleted_at IS NULL')
      .all(`%${clean}%`) as Array<{ channel_id: string }>;
    return rows.map((r) => r.channel_id).filter(Boolean);
  }

  function recordBlobReady(sha256: string): { localChangeSeq: number; changedChannels: string[] } {
    const clean = sha256.trim().toLowerCase();
    const db = resolveDb();
    const nextSeq = getLocalChangeSeq() + 1;
    const changedChannels = findChannelIdsForBlob(clean);
    const prevLog = readBlobReadyLog(db);
    const nextLog = [...prevLog, { seq: nextSeq, sha256: clean, channelIds: changedChannels }].slice(
      -MAX_BLOB_READY_LOG_ENTRIES,
    );
    setLocalChangeSeq(db, nextSeq);
    db.prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(BLOB_READY_LOG_CONFIG_KEY, JSON.stringify(nextLog));
    return { localChangeSeq: nextSeq, changedChannels };
  }

  function listMissingBlobs(limit = 50, offset = 0): SyncBlobRecord[] {
    const db = resolveDb();
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 1_000));
    const safeOffset = Math.max(0, Math.floor(offset));
    const rows = db
      .prepare(
        `SELECT sha256, local_path, mime_type, size_bytes, status, updated_at
         FROM sync_blobs
         WHERE status = 'missing'
            OR (status = 'ready' AND (size_bytes <= 0 OR local_path = ''))
         ORDER BY updated_at ASC, sha256 ASC
         LIMIT ? OFFSET ?`,
      )
      .all(safeLimit, safeOffset) as Array<{
        sha256: string;
        local_path: string;
        mime_type: string;
        size_bytes: number;
        status: SyncBlobStatus;
        updated_at: string;
      }>;
    return rows.map((row) => ({
      sha256: row.sha256,
      localPath: row.local_path,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      status: row.status,
      updatedAt: row.updated_at,
    }));
  }

  return {
    getOrCreateInstanceEpoch,
    getLocalChangeSeq,
    bumpLocalChangeSeq,
    getMaxOriginSeq,
    getMaxHlc,
    getWatermarks,
    getOpsMissingForPeer,
    getChangesSince,
    getNextNodeRev,
    getNextAgentRev,
    getNextTaskRev,
    getNextSubtaskRev,
    getNextTaskMemberRev,
    getNextChannelRev,
    applySyncOpsTransaction,
    purgeUnpairedPeer,
    listReplicatedNodes,
    getReplicatedNode,
    listReplicatedAgents,
    getReplicatedAgent,
    listReplicatedTasks,
    listReplicatedSubtasks,
    listReplicatedTaskMembers,
    getReadCursor,
    listReadCursors,
    getBlob,
    upsertBlob,
    listMissingBlobs,
    findChannelIdsForBlob,
    recordBlobReady,
  };
}

export type SyncRepository = ReturnType<typeof createSyncRepository>;
