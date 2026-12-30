import crypto from 'node:crypto';

import type { Database } from 'better-sqlite3';

import {
  DEFAULT_GROUP_MESSAGE_DELIVERY_MODE,
  normalizeGroupChannelDefaultResponder,
  parseGroupMessageDeliveryMode,
  type GroupChannelDefaultResponder,
  type GroupMessageDeliveryMode,
} from '@shared/group-chat-wave3-contract.js';
import {
  buildLegacyMessageSortKey,
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { getConnection } from '@/modules/database/connection.js';
import { escapeSqlLikePattern } from '@/modules/database/sqlite-helpers.js';
import type {
  CreateGroupMessageDbInput,
  GroupChannelKind,
  GroupChannelParticipant,
  GroupChannelParticipantKind,
  GroupChannelRecord,
  GroupChannelSummary,
  GroupCursorRecord,
  GroupMemberActivityStat,
  GroupMessageAttachment,
  GroupMessageKind,
  GroupMessageRecord,
  GroupMessageSenderType,
  UpsertGroupChannelDbInput,
  WorkbenchTaskStatus,
} from '@/shared/types.js';

const MAIN_GROUP_CHANNEL_ID = 'group';
const MAIN_GROUP_DEFAULT_TITLE = '总工作群';
const VALID_PARTICIPANT_KINDS = new Set<GroupChannelParticipantKind>(['user', 'owner', 'task', 'session']);
const VALID_PROJECT_STATUSES = new Set<WorkbenchTaskStatus>(['todo', 'in_progress', 'in_review', 'done', 'archived']);

function normalizeProjectStatus(raw?: string | null): WorkbenchTaskStatus | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim() as WorkbenchTaskStatus;
  return VALID_PROJECT_STATUSES.has(trimmed) ? trimmed : null;
}

type GroupChannelRow = {
  id: string;
  kind: GroupChannelKind;
  title: string;
  avatar?: string | null;
  project_node_id?: string | null;
  project_id?: string | null;
  project_status?: string | null;
  participants_json: string;
  rev?: number;
  deleted_at?: string | null;
  updated_hlc?: string | null;
  hidden?: number;
  auto_wake_paused_at?: string | null;
  auto_wake_pause_reason?: string | null;
  default_responder?: string | null;
  created_at: string;
  updated_at: string;
};

type GroupMessageRow = {
  id: number;
  msg_uid: string;
  sort_key: string;
  channel_id?: string | null;
  sender_type: GroupMessageSenderType;
  sender_name: string;
  node_id: string;
  node_name: string;
  task_id: string | null;
  task_title: string | null;
  agent_id?: string | null;
  session_id: string | null;
  provider: string | null;
  avatar_pokemon_id?: number | null;
  kind: GroupMessageKind;
  background: string | null;
  conclusion: string | null;
  content: string;
  artifacts_json: string;
  attachments_json?: string | null;
  mentions_json: string;
  needs_user_attention: number;
  delivery_mode?: string | null;
  created_at: string;
  deleted_at?: string | null;
};

export type GroupChannelRecordWithWave3 = GroupChannelRecord & {
  defaultResponder?: GroupChannelDefaultResponder | null;
};

export type GroupChannelSummaryWithWave3 = GroupChannelSummary & {
  defaultResponder?: GroupChannelDefaultResponder | null;
};

export type GroupMessageRecordWithWave3 = GroupMessageRecord & {
  deliveryMode?: GroupMessageDeliveryMode;
};

export type UpsertGroupChannelDbInputWithWave3 = UpsertGroupChannelDbInput & {
  defaultResponder?: GroupChannelDefaultResponder | null;
};

export type CreateGroupMessageDbInputWithWave3 = CreateGroupMessageDbInput & {
  deliveryMode?: GroupMessageDeliveryMode;
};

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

function normalizeStringArray(values: string[] | undefined, kind: 'artifact' | 'mention'): string[] {
  if (!Array.isArray(values)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = kind === 'artifact' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
  }
  return deduped;
}

function parseParticipantsJson(raw: string | null | undefined): GroupChannelParticipant[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: GroupChannelParticipant[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec.key === 'string' ? rec.key.trim() : '';
      const kind = typeof rec.kind === 'string' && VALID_PARTICIPANT_KINDS.has(rec.kind as GroupChannelParticipantKind)
        ? (rec.kind as GroupChannelParticipantKind)
        : null;
      const nodeId = typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : '';
      const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : key;
      if (!key || !kind) continue;
      results.push({
        key,
        kind,
        nodeId,
        ...(typeof rec.nodeName === 'string' && rec.nodeName.trim() ? { nodeName: rec.nodeName.trim() } : {}),
        ...(typeof rec.taskId === 'string' && rec.taskId.trim() ? { taskId: rec.taskId.trim() } : {}),
        ...(typeof rec.taskTitle === 'string' && rec.taskTitle.trim() ? { taskTitle: rec.taskTitle.trim() } : {}),
        ...(typeof rec.sessionLabel === 'string' && rec.sessionLabel.trim() ? { sessionLabel: rec.sessionLabel.trim() } : {}),
        ...(typeof rec.agentId === 'string' && rec.agentId.trim() ? { agentId: rec.agentId.trim() } : {}),
        ...(typeof rec.memberRole === 'string' && rec.memberRole.trim() ? { memberRole: rec.memberRole.trim() } : {}),
        ...(typeof rec.avatarPokemonId === 'number' && Number.isInteger(rec.avatarPokemonId) && rec.avatarPokemonId > 0
          ? { avatarPokemonId: rec.avatarPokemonId }
          : rec.avatarPokemonId === null
            ? { avatarPokemonId: null }
            : {}),
        label,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Normalizes channel participants for durable SQLite persistence (`group_channels.participants_json`).
 * FRIDAY v3.1.0 permanently strips ephemeral `sessionId` from persisted channel participants.
 */
function normalizeParticipants(participants: GroupChannelParticipant[] | undefined): GroupChannelParticipant[] {
  if (!Array.isArray(participants)) return [];
  const byKey = new Map<string, GroupChannelParticipant>();
  for (const item of participants) {
    const key = item.key?.trim();
    if (!key) continue;
    byKey.set(key, {
      key,
      kind: item.kind,
      nodeId: item.nodeId?.trim() || '',
      ...(item.nodeName?.trim() ? { nodeName: item.nodeName.trim() } : {}),
      ...(item.taskId?.trim() ? { taskId: item.taskId.trim() } : {}),
      ...(item.taskTitle?.trim() ? { taskTitle: item.taskTitle.trim() } : {}),
      ...(item.sessionLabel?.trim() ? { sessionLabel: item.sessionLabel.trim() } : {}),
      ...(item.agentId?.trim() ? { agentId: item.agentId.trim() } : {}),
      ...(item.memberRole?.trim() ? { memberRole: item.memberRole.trim() } : {}),
      ...(typeof item.avatarPokemonId === 'number' && Number.isInteger(item.avatarPokemonId) && item.avatarPokemonId > 0
        ? { avatarPokemonId: item.avatarPokemonId }
        : item.avatarPokemonId === null
          ? { avatarPokemonId: null }
          : {}),
      label: item.label?.trim() || key,
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function parseAttachmentsJson(raw: string | null | undefined): GroupMessageAttachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: GroupMessageAttachment[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.kind === 'image') {
        const filename = typeof rec.filename === 'string' ? rec.filename.trim() : '';
        const url = typeof rec.url === 'string' ? rec.url.trim() : '';
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : filename;
        const sha256 = typeof rec.sha256 === 'string' && rec.sha256.trim() ? rec.sha256.trim().toLowerCase() : undefined;
        const mimeType = typeof rec.mimeType === 'string' && rec.mimeType.trim() ? rec.mimeType.trim() : undefined;
        const blobUrl = typeof rec.blobUrl === 'string' && rec.blobUrl.trim()
          ? rec.blobUrl.trim()
          : (sha256 ? `/api/sync/blobs/${sha256}` : undefined);
        if (!filename && !url && !sha256) continue;
        results.push({
          kind: 'image',
          filename: filename || (sha256 ? `${sha256}.png` : 'image.png'),
          url: url || blobUrl || '',
          name: name || filename || 'image',
          ...(typeof rec.nodeId === 'string' && rec.nodeId.trim() ? { nodeId: rec.nodeId.trim() } : {}),
          ...(typeof rec.originalPath === 'string' && rec.originalPath.trim() ? { originalPath: rec.originalPath.trim() } : {}),
          ...(sha256 ? { sha256 } : {}),
          ...(mimeType ? { mimeType } : {}),
          ...(blobUrl ? { blobUrl } : {}),
        });
      } else if (rec.kind === 'file') {
        const nodeId = typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : '';
        const filePath = typeof rec.path === 'string' ? rec.path.trim() : '';
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : filePath;
        if (!filePath) continue;
        results.push({
          kind: 'file',
          nodeId,
          path: filePath,
          name,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

function normalizeAttachmentsInput(attachments: GroupMessageAttachment[] | undefined): GroupMessageAttachment[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return parseAttachmentsJson(JSON.stringify(attachments));
}

function normalizeStoredPokemonId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1025
    ? value
    : null;
}

function mapChannelRow(
  row: GroupChannelRow,
  replicatedStatus?: WorkbenchTaskStatus | null,
): GroupChannelRecordWithWave3 {
  const projectNodeId = row.project_node_id?.trim() || null;
  const projectId = row.project_id?.trim() || null;
  const projectStatus = replicatedStatus ?? normalizeProjectStatus(row.project_status);
  const defaultResponder = normalizeGroupChannelDefaultResponder(row.default_responder ?? null) ?? null;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    avatar: row.avatar ?? null,
    projectNodeId,
    projectId,
    projectStatus,
    participants: parseParticipantsJson(row.participants_json),
    rev: typeof row.rev === 'number' ? row.rev : 1,
    deletedAt: row.deleted_at ?? null,
    hidden: Boolean(row.hidden),
    autoWakePausedAt: row.auto_wake_paused_at ?? null,
    autoWakePauseReason: row.auto_wake_pause_reason ?? null,
    defaultResponder,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const V310_STRIP_SESSION_ID_MIGRATION_KEY = 'migration_v310_strip_channel_participant_session_id';
const v310MigratedDatabases = new WeakSet<Database>();
const v342GroupMessagesSchemaEnsured = new WeakSet<Database>();
const v362Wave3GroupChatSchemaEnsured = new WeakSet<Database>();

function ensureV362Wave3GroupChatSchema(db: Database): void {
  if (v362Wave3GroupChatSchemaEnsured.has(db)) return;
  try {
    const channelColumns = db
      .prepare('PRAGMA table_info(group_channels)')
      .all() as Array<{ name: string }>;
    if (channelColumns.length > 0 && !channelColumns.some((col) => col.name === 'default_responder')) {
      db.exec('ALTER TABLE group_channels ADD COLUMN default_responder TEXT');
    }
    const msgColumns = db
      .prepare('PRAGMA table_info(group_messages)')
      .all() as Array<{ name: string }>;
    if (msgColumns.length > 0 && !msgColumns.some((col) => col.name === 'delivery_mode')) {
      db.exec('ALTER TABLE group_messages ADD COLUMN delivery_mode TEXT');
    }
    if (channelColumns.length > 0 && msgColumns.length > 0) {
      v362Wave3GroupChatSchemaEnsured.add(db);
    }
  } catch {
    // Allow isolated unit tests with minimal schemas to proceed without crashing.
  }
}

function ensureV342GroupMessagesSchema(db: Database): void {
  if (v342GroupMessagesSchemaEnsured.has(db)) return;
  try {
    const columns = db
      .prepare('PRAGMA table_info(group_messages)')
      .all() as Array<{ name: string }>;
    if (columns.length === 0) return;
    if (!columns.some((col) => col.name === 'deleted_at')) {
      db.exec('ALTER TABLE group_messages ADD COLUMN deleted_at TEXT');
    }
    v342GroupMessagesSchemaEnsured.add(db);
  } catch {
    // Allow isolated unit tests with minimal schemas to proceed without crashing.
  }
}

function stripSessionIdsFromParticipantsJson(raw: string): { changed: boolean; nextJson: string } {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { changed: false, nextJson: raw };
    let changed = false;
    const cleaned = parsed.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      if (!('sessionId' in rec)) return rec;
      changed = true;
      const copy = { ...rec };
      delete copy.sessionId;
      return copy;
    });
    return changed ? { changed: true, nextJson: JSON.stringify(cleaned) } : { changed: false, nextJson: raw };
  } catch {
    return { changed: false, nextJson: raw };
  }
}

/**
 * Idempotent v3.1.0 schema upgrade + one-time startup migration for `group_channels`:
 * 1. Adds nullable `auto_wake_paused_at` and `auto_wake_pause_reason` columns if absent.
 * 2. Strips any historical `sessionId` keys from `group_channels.participants_json` once
 *    (preserving all historical `group_messages` untouched for read-only display).
 */
function ensureV310GroupChannelsSchemaAndMigrate(db: Database): void {
  if (v310MigratedDatabases.has(db)) return;
  try {
    const columns = db
      .prepare('PRAGMA table_info(group_channels)')
      .all() as Array<{ name: string }>;
    if (columns.length === 0) {
      return;
    }
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('auto_wake_paused_at')) {
      db.exec('ALTER TABLE group_channels ADD COLUMN auto_wake_paused_at TEXT');
    }
    if (!columnNames.has('auto_wake_pause_reason')) {
      db.exec('ALTER TABLE group_channels ADD COLUMN auto_wake_pause_reason TEXT');
    }

    const hasAppConfig = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_config'").get(),
    );
    const alreadyMigrated = hasAppConfig
      ? Boolean(
          (
            db.prepare('SELECT value FROM app_config WHERE key = ?').get(V310_STRIP_SESSION_ID_MIGRATION_KEY) as
              | { value?: string }
              | undefined
          )?.value === '1',
        )
      : false;

    if (!alreadyMigrated) {
      const rows = db
        .prepare("SELECT id, participants_json FROM group_channels WHERE participants_json LIKE '%sessionId%'")
        .all() as Array<{ id: string; participants_json: string }>;
      if (rows.length > 0) {
        const updateStmt = db.prepare('UPDATE group_channels SET participants_json = ? WHERE id = ?');
        const tx = db.transaction(() => {
          for (const row of rows) {
            const { changed, nextJson } = stripSessionIdsFromParticipantsJson(row.participants_json);
            if (changed) {
              updateStmt.run(nextJson, row.id);
            }
          }
        });
        tx();
      }
      if (hasAppConfig) {
        db.prepare(
          `INSERT INTO app_config (key, value) VALUES (?, '1')
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP`,
        ).run(V310_STRIP_SESSION_ID_MIGRATION_KEY);
      }
    }

    v310MigratedDatabases.add(db);
  } catch {
    // Allow isolated unit tests with minimal schemas to proceed without crashing.
  }
}

function mapMessageRow(row: GroupMessageRow): GroupMessageRecordWithWave3 {
  const avatarPokemonId = normalizeStoredPokemonId(row.avatar_pokemon_id);
  const sortKey = row.sort_key?.trim() || buildLegacyMessageSortKey(row.created_at, row.msg_uid);
  const deliveryMode = parseGroupMessageDeliveryMode(row.delivery_mode) ?? DEFAULT_GROUP_MESSAGE_DELIVERY_MODE;
  return {
    msgUid: row.msg_uid,
    sortKey,
    channelId: row.channel_id?.trim() || MAIN_GROUP_CHANNEL_ID,
    senderType: row.sender_type,
    senderName: row.sender_name,
    nodeId: row.node_id,
    nodeName: row.node_name,
    taskId: row.task_id,
    taskTitle: row.task_title,
    agentId: row.agent_id?.trim() || null,
    sessionId: row.session_id,
    provider: row.provider,
    ...(avatarPokemonId !== null ? { avatarPokemonId } : {}),
    kind: row.kind,
    background: row.background,
    conclusion: row.conclusion,
    content: row.content,
    artifacts: parseStringArrayJson(row.artifacts_json),
    attachments: parseAttachmentsJson(row.attachments_json),
    mentions: parseStringArrayJson(row.mentions_json),
    needsUserAttention: Boolean(row.needs_user_attention),
    deliveryMode,
    createdAt: row.created_at,
  };
}

const IMAGE_FILE_EXTENSION_SET = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.avif',
]);

export type GroupMessageSearchKind = 'all' | 'image' | 'file';

export type SearchGroupMessagesDbOptions = {
  query?: string;
  channelIds: readonly string[];
  sender?: string;
  kind?: GroupMessageSearchKind;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
};

export type SearchGroupMessagesChannelCount = {
  channelId: string;
  matchCount: number;
  latestPreview: string;
  latestCreatedAt: string;
  latestSortKey: string;
};

export type SearchGroupMessagesDbResult = {
  items: GroupMessageRecord[];
  total: number;
  hasMore: boolean;
  channelCounts: SearchGroupMessagesChannelCount[];
};

function hasImageExtension(rawPath: string | null | undefined): boolean {
  if (!rawPath) return false;
  const clean = rawPath.split(/[?#]/)[0]?.trim() || '';
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  return IMAGE_FILE_EXTENSION_SET.has(clean.slice(dotIdx).toLowerCase());
}

function matchesSearchMediaKind(message: GroupMessageRecord, kind: GroupMessageSearchKind): boolean {
  if (kind === 'all') return true;
  const attachments = message.attachments ?? [];
  const artifacts = message.artifacts ?? [];

  const hasImage =
    attachments.some((att) => att.kind === 'image' || hasImageExtension(att.path || att.name))
    || artifacts.some((art) => hasImageExtension(art));
  if (kind === 'image') {
    return hasImage;
  }

  const hasFile =
    attachments.some((att) => att.kind !== 'image' && !hasImageExtension(att.path || att.name))
    || artifacts.some((art) => Boolean(art?.trim()) && !hasImageExtension(art));
  return hasFile;
}

function clampLimit(limit: number | undefined, fallback = 50, max = 200): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

function normalizeChannelId(channelId?: string | null): string {
  const trimmed = channelId?.trim();
  return trimmed || MAIN_GROUP_CHANNEL_ID;
}

/** Resolves the legacy cursor key format (kept only for deterministic entity_key naming `<readerId>@<channelId>`). */
export function resolveChannelCursorKey(readerId: string, channelId?: string | null): string {
  const normalizedReader = readerId.trim();
  const normalizedChannel = normalizeChannelId(channelId);
  return `${normalizedReader}@${normalizedChannel}`;
}

function buildMessagePreviewFromFields(
  content?: string | null,
  conclusion?: string | null,
  background?: string | null,
): string | null {
  const raw = (content || conclusion || background || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

function buildMessagePreview(message: GroupMessageRecord | null): string | null {
  if (!message) return null;
  return buildMessagePreviewFromFields(message.content, message.conclusion, message.background);
}

/** Determines whether a channel belongs to an allowed peer set (self + paired peers). */
function isChannelOwnedByAllowedPeers(
  channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'projectNodeId'>,
  allowedPeerIds: ReadonlySet<string>,
): boolean {
  if (channel.id === MAIN_GROUP_CHANNEL_ID) return true;
  if (channel.projectNodeId) {
    return allowedPeerIds.has(channel.projectNodeId);
  }
  if (channel.kind === 'dm') {
    const parsed = parseCanonicalDmChannelId(channel.id);
    if (!parsed) return true;
    for (const key of parsed) {
      if (key === USER_GLOBAL_ID) continue;
      const agent = parseCanonicalAgentKey(key);
      if (agent && !allowedPeerIds.has(agent.peerId)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * FRIDAY v3.0.0 Local-First SQLite repository for group channels, messages (`sort_key`),
 * and Max-CRDT read cursors (`replicated_read_cursors`).
 */
export function createGroupChatRepository(resolveDbRaw: () => Database = getConnection) {
  const resolveDb = (): Database => {
    const db = resolveDbRaw();
    ensureV310GroupChannelsSchemaAndMigrate(db);
    ensureV342GroupMessagesSchema(db);
    ensureV362Wave3GroupChatSchema(db);
    return db;
  };
  const getDb = resolveDb;
  let lastGeneratedCreatedAtMs = 0;
  const nextLocalCreatedAtIso = (): string => {
    const nowMs = Date.now();
    const monotonicMs = nowMs > lastGeneratedCreatedAtMs ? nowMs : lastGeneratedCreatedAtMs + 1;
    lastGeneratedCreatedAtMs = monotonicMs;
    return new Date(monotonicMs).toISOString();
  };

  const loadReplicatedTaskStatusMap = (db: Database): Map<string, WorkbenchTaskStatus> => {
    const map = new Map<string, WorkbenchTaskStatus>();
    const rows = db
      .prepare('SELECT owner_peer_id, task_id, status FROM replicated_tasks WHERE deleted_at IS NULL')
      .all() as Array<{ owner_peer_id: string; task_id: string; status: string }>;
    for (const row of rows) {
      const status = normalizeProjectStatus(row.status);
      if (status) {
        map.set(`${row.owner_peer_id}\0${row.task_id}`, status);
      }
    }
    return map;
  };

  const resolveChannelWithLiveStatus = (
    db: Database,
    row: GroupChannelRow,
    statusMap?: ReadonlyMap<string, WorkbenchTaskStatus>,
  ): GroupChannelRecordWithWave3 => {
    const projectNodeId = row.project_node_id?.trim() || null;
    const projectId = row.project_id?.trim() || null;
    if (projectNodeId && projectId) {
      if (statusMap) {
        return mapChannelRow(row, statusMap.get(`${projectNodeId}\0${projectId}`) ?? null);
      }
      const taskRow = db
        .prepare('SELECT status FROM replicated_tasks WHERE owner_peer_id = ? AND task_id = ? AND deleted_at IS NULL LIMIT 1')
        .get(projectNodeId, projectId) as { status?: string } | undefined;
      return mapChannelRow(row, normalizeProjectStatus(taskRow?.status));
    }
    return mapChannelRow(row);
  };

  const ensureDefaultGroupChannel = (): void => {
    resolveDb()
      .prepare(`
        INSERT OR IGNORE INTO group_channels (id, kind, title, participants_json, rev, hidden)
        VALUES (?, 'group', ?, '[]', 1, 0)
      `)
      .run(MAIN_GROUP_CHANNEL_ID, MAIN_GROUP_DEFAULT_TITLE);
  };

  const getChannelById = (channelId: string): GroupChannelRecordWithWave3 | null => {
    const normalizedId = normalizeChannelId(channelId);
    if (normalizedId === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM group_channels WHERE id = ? AND deleted_at IS NULL')
      .get(normalizedId) as GroupChannelRow | undefined;
    return row ? resolveChannelWithLiveStatus(db, row) : null;
  };

  const findProjectChannel = (
    projectNodeId: string,
    projectId: string,
  ): GroupChannelRecord | null => {
    const cleanNodeId = projectNodeId.trim();
    const cleanProjectId = projectId.trim();
    if (!cleanNodeId || !cleanProjectId) return null;
    const db = resolveDb();
    const row = db
      .prepare(
        `SELECT * FROM group_channels
         WHERE project_node_id = ? AND project_id = ? AND deleted_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(cleanNodeId, cleanProjectId) as GroupChannelRow | undefined;
    return row ? resolveChannelWithLiveStatus(db, row) : null;
  };

  const upsertChannel = (
    input: UpsertGroupChannelDbInputWithWave3,
  ): { channel: GroupChannelRecordWithWave3; created: boolean; projectStatusChanged: boolean } => {
    const db = getDb();
    const id = normalizeChannelId(input.id);
    const rawExistingRow = db
      .prepare('SELECT * FROM group_channels WHERE id = ?')
      .get(id) as GroupChannelRow | undefined;
    const existing = rawExistingRow && !rawExistingRow.deleted_at
      ? resolveChannelWithLiveStatus(db, rawExistingRow)
      : null;
    const prevStoredProjectStatus = normalizeProjectStatus(rawExistingRow?.project_status);
    const participants = normalizeParticipants(input.participants);
    const now = input.updatedAt?.trim() || new Date().toISOString();
    const createdAt = input.createdAt?.trim() || now;
    const title = input.title.trim() || (id === MAIN_GROUP_CHANNEL_ID ? MAIN_GROUP_DEFAULT_TITLE : id);

    if (!existing) {
      const insertProjectNodeId = input.projectNodeId?.trim() || null;
      const insertProjectId = input.projectId?.trim() || null;
      const insertProjectStatus = input.projectStatus !== undefined
        ? normalizeProjectStatus(input.projectStatus)
        : null;
      const insertPausedAt = input.autoWakePausedAt !== undefined ? (input.autoWakePausedAt ?? null) : null;
      const insertPauseReason = input.autoWakePauseReason !== undefined ? (input.autoWakePauseReason ?? null) : null;
      const insertDefaultResponder = input.defaultResponder !== undefined
        ? (normalizeGroupChannelDefaultResponder(input.defaultResponder) ?? null)
        : null;
      const nextRev = (rawExistingRow?.rev ?? 0) + 1;
      db.prepare(
        `INSERT INTO group_channels (
           id, kind, title, avatar, project_node_id, project_id, project_status,
           participants_json, rev, deleted_at, hidden, auto_wake_paused_at, auto_wake_pause_reason,
           default_responder, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           avatar = excluded.avatar,
           project_node_id = excluded.project_node_id,
           project_id = excluded.project_id,
           project_status = excluded.project_status,
           participants_json = excluded.participants_json,
           rev = excluded.rev,
           deleted_at = NULL,
           hidden = 0,
           auto_wake_paused_at = excluded.auto_wake_paused_at,
           auto_wake_pause_reason = excluded.auto_wake_pause_reason,
           default_responder = excluded.default_responder,
           updated_at = excluded.updated_at`,
      ).run(
        id,
        input.kind,
        title,
        input.avatar ?? null,
        insertProjectNodeId,
        insertProjectId,
        insertProjectStatus,
        JSON.stringify(participants),
        nextRev,
        insertPausedAt,
        insertPauseReason,
        insertDefaultResponder,
        createdAt,
        now,
      );
      const created = getChannelById(id);
      if (!created) {
        throw new Error(`Failed to load created group channel "${id}"`);
      }
      return { channel: created, created: true, projectStatusChanged: insertProjectStatus !== null };
    }

    const mergedParticipants = participants.length > 0 ? participants : existing.participants;
    const nextTitle = input.title.trim() || existing.title;
    const nextAvatar = input.avatar !== undefined ? (input.avatar ?? null) : (existing.avatar ?? null);
    const nextProjectNodeId = input.projectNodeId !== undefined
      ? (input.projectNodeId?.trim() || null)
      : (existing.projectNodeId ?? null);
    const nextProjectId = input.projectId !== undefined
      ? (input.projectId?.trim() || null)
      : (existing.projectId ?? null);
    const nextProjectStatus = input.projectStatus !== undefined
      ? normalizeProjectStatus(input.projectStatus)
      : (existing.projectStatus ?? null);
    const nextPausedAt = input.autoWakePausedAt !== undefined
      ? (input.autoWakePausedAt ?? null)
      : (existing.autoWakePausedAt ?? null);
    const nextPauseReason = input.autoWakePauseReason !== undefined
      ? (input.autoWakePauseReason ?? null)
      : (existing.autoWakePauseReason ?? null);
    const nextDefaultResponder = input.defaultResponder !== undefined
      ? (normalizeGroupChannelDefaultResponder(input.defaultResponder) ?? null)
      : (existing.defaultResponder ?? null);
    const nextRev = (rawExistingRow?.rev ?? 1) + 1;

    db.prepare(
      `UPDATE group_channels
       SET title = ?, avatar = ?, project_node_id = ?, project_id = ?, project_status = ?,
           participants_json = ?, rev = ?, auto_wake_paused_at = ?, auto_wake_pause_reason = ?,
           default_responder = ?,
           updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE id = ?`,
    ).run(
      nextTitle,
      nextAvatar,
      nextProjectNodeId,
      nextProjectId,
      nextProjectStatus,
      JSON.stringify(mergedParticipants),
      nextRev,
      nextPausedAt,
      nextPauseReason,
      nextDefaultResponder,
      now,
      now,
      id,
    );

    const updated = getChannelById(id);
    if (!updated) {
      throw new Error(`Failed to reload group channel "${id}"`);
    }
    return {
      channel: updated,
      created: false,
      projectStatusChanged: prevStoredProjectStatus !== nextProjectStatus,
    };
  };

  const updateChannelAvatar = (channelId: string, avatar: string | null): GroupChannelRecord | null => {
    const db = resolveDb();
    const id = normalizeChannelId(channelId);
    const existing = getChannelById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE group_channels
       SET avatar = ?, rev = rev + 1, updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE id = ?`,
    ).run(avatar ?? null, now, now, id);
    return getChannelById(id);
  };

  const setChannelHidden = (channelId: string, hidden: boolean): GroupChannelRecord | null => {
    const db = getDb();
    const id = normalizeChannelId(channelId);
    const existing = getChannelById(id);
    if (!existing) return null;
    db.prepare('UPDATE group_channels SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id);
    return getChannelById(id);
  };

  /**
   * Persists or clears the agent-to-agent DM auto-wakeup circuit-breaker pause state on `group_channels`.
   */
  const setChannelAutoWakePause = (
    channelId: string,
    pausedAt: string | null,
    reason: string | null,
  ): GroupChannelRecordWithWave3 | null => {
    const db = getDb();
    const id = normalizeChannelId(channelId);
    const existing = getChannelById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const cleanPausedAt = pausedAt?.trim() || null;
    const cleanReason = cleanPausedAt ? (reason?.trim() || null) : null;
    db.prepare(
      `UPDATE group_channels
       SET auto_wake_paused_at = ?, auto_wake_pause_reason = ?, rev = rev + 1,
           updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE id = ?`,
    ).run(cleanPausedAt, cleanReason, now, now, id);
    return getChannelById(id);
  };

  /**
   * Persists or clears the Wave 3 channel `defaultResponder` policy on `group_channels`.
   * Pass `{ bumpRev: false }` when applying a replicated sync op whose `rev` was already written.
   */
  const setChannelDefaultResponder = (
    channelId: string,
    defaultResponder: GroupChannelDefaultResponder | null,
    options?: { bumpRev?: boolean },
  ): GroupChannelRecordWithWave3 | null => {
    const db = getDb();
    const id = normalizeChannelId(channelId);
    const existing = getChannelById(id);
    if (!existing) return null;
    const normalized = normalizeGroupChannelDefaultResponder(defaultResponder);
    if (normalized === undefined) return null;
    const now = new Date().toISOString();
    if (options?.bumpRev === false) {
      db.prepare('UPDATE group_channels SET default_responder = ? WHERE id = ?').run(normalized, id);
    } else {
      db.prepare(
        `UPDATE group_channels
         SET default_responder = ?, rev = rev + 1,
             updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
         WHERE id = ?`,
      ).run(normalized, now, now, id);
    }
    return getChannelById(id);
  };

  /**
   * Persists the Wave 3 `delivery_mode` column (`'action' | 'status'`) onto an existing `group_messages` row
   * (used by sync op hooks so synced messages preserve their wakeup intent across nodes).
   */
  const setMessageDeliveryMode = (
    msgUid: string,
    deliveryMode: GroupMessageDeliveryMode,
  ): void => {
    const cleanUid = msgUid.trim();
    if (!cleanUid) return;
    const db = getDb();
    const normalized = parseGroupMessageDeliveryMode(deliveryMode) ?? DEFAULT_GROUP_MESSAGE_DELIVERY_MODE;
    db.prepare('UPDATE group_messages SET delivery_mode = ? WHERE msg_uid = ?').run(normalized, cleanUid);
  };

  /** Runs or re-verifies the idempotent v3.1.0 `participants_json` `sessionId` stripping migration. */
  const stripSessionIdsFromChannelParticipants = (): { cleanedChannels: number } => {
    const db = getDb();
    const rows = db
      .prepare("SELECT id, participants_json FROM group_channels WHERE participants_json LIKE '%sessionId%'")
      .all() as Array<{ id: string; participants_json: string }>;
    let cleanedChannels = 0;
    if (rows.length > 0) {
      const updateStmt = db.prepare('UPDATE group_channels SET participants_json = ? WHERE id = ?');
      const tx = db.transaction(() => {
        for (const row of rows) {
          const { changed, nextJson } = stripSessionIdsFromParticipantsJson(row.participants_json);
          if (changed) {
            updateStmt.run(nextJson, row.id);
            cleanedChannels += 1;
          }
        }
      });
      tx();
    }
    return { cleanedChannels };
  };

  const listChannels = (): GroupChannelRecord[] => {
    ensureDefaultGroupChannel();
    const db = getDb();
    const statusMap = loadReplicatedTaskStatusMap(db);
    const rows = db
      .prepare('SELECT * FROM group_channels WHERE deleted_at IS NULL')
      .all() as GroupChannelRow[];
    return rows.map((row) => resolveChannelWithLiveStatus(db, row, statusMap));
  };

  const touchChannel = (channelId: string, timestamp: string): void => {
    const db = resolveDb();
    const id = normalizeChannelId(channelId);
    if (id === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    db.prepare(
      `UPDATE group_channels
       SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE id = ?`,
    ).run(timestamp, timestamp, id);
  };

  const getMessageByUid = (
    msgUid: string,
    options?: { includeDeleted?: boolean },
  ): GroupMessageRecordWithWave3 | null => {
    const querySql = options?.includeDeleted
      ? 'SELECT * FROM group_messages WHERE msg_uid = ?'
      : 'SELECT * FROM group_messages WHERE msg_uid = ? AND deleted_at IS NULL';
    const row = resolveDb()
      .prepare(querySql)
      .get(msgUid) as GroupMessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  };

  const softDeleteMessage = (
    msgUid: string,
    deletedAt?: string,
  ): { msgUid: string; channelId: string; deletedAt: string } | null => {
    const db = resolveDb();
    const cleanUid = msgUid.trim();
    if (!cleanUid) return null;
    const row = db
      .prepare('SELECT channel_id, deleted_at FROM group_messages WHERE msg_uid = ? LIMIT 1')
      .get(cleanUid) as { channel_id: string | null; deleted_at: string | null } | undefined;
    if (!row || row.deleted_at) return null;
    const effectiveDeletedAt = deletedAt?.trim() || new Date().toISOString();
    const res = db
      .prepare('UPDATE group_messages SET deleted_at = ? WHERE msg_uid = ? AND deleted_at IS NULL')
      .run(effectiveDeletedAt, cleanUid);
    if (res.changes === 0) return null;
    return {
      msgUid: cleanUid,
      channelId: row.channel_id?.trim() || MAIN_GROUP_CHANNEL_ID,
      deletedAt: effectiveDeletedAt,
    };
  };

  const insertMessage = (
    input: CreateGroupMessageDbInputWithWave3,
  ): { message: GroupMessageRecordWithWave3; deduplicated: boolean } => {
    const db = resolveDb();
    const msgUid = input.msgUid?.trim() || crypto.randomUUID();
    const existing = getMessageByUid(msgUid, { includeDeleted: true });
    if (existing) {
      return { message: existing, deduplicated: true };
    }

    const channelId = normalizeChannelId(input.channelId);
    if (channelId === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    const artifacts = normalizeStringArray(input.artifacts, 'artifact');
    const attachments = normalizeAttachmentsInput(input.attachments);
    const mentions = normalizeStringArray(input.mentions, 'mention');
    const createdAt = input.createdAt?.trim() || nextLocalCreatedAtIso();
    const sortKey = input.sortKey?.trim() || buildLegacyMessageSortKey(createdAt, msgUid);
    const avatarPokemonId = normalizeStoredPokemonId(input.avatarPokemonId);
    const deliveryMode = parseGroupMessageDeliveryMode(input.deliveryMode) ?? DEFAULT_GROUP_MESSAGE_DELIVERY_MODE;

    db.prepare(
      `INSERT INTO group_messages (
         msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name,
         task_id, task_title, agent_id, session_id, provider, avatar_pokemon_id,
         kind, background, conclusion, content, artifacts_json, attachments_json,
         mentions_json, needs_user_attention, delivery_mode, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      msgUid,
      sortKey,
      channelId,
      input.senderType,
      input.senderName.trim() || 'Agent',
      input.nodeId?.trim() || '',
      input.nodeName?.trim() || '',
      input.taskId?.trim() || null,
      input.taskTitle?.trim() || null,
      input.agentId?.trim() || null,
      input.sessionId?.trim() || null,
      input.provider?.trim() || null,
      avatarPokemonId,
      input.kind ?? 'chat',
      input.background?.trim() || null,
      input.conclusion?.trim() || null,
      input.content ?? '',
      JSON.stringify(artifacts),
      JSON.stringify(attachments),
      JSON.stringify(mentions),
      input.needsUserAttention ? 1 : 0,
      deliveryMode,
      createdAt,
    );

    touchChannel(channelId, createdAt);
    const created = getMessageByUid(msgUid);
    if (!created) {
      throw new Error(`Failed to load inserted group message "${msgUid}"`);
    }
    return { message: created, deduplicated: false };
  };

  /**
   * Lists messages strictly ordered by deterministic global `sort_key` (HLC + epoch + seq).
   * - `afterCursor`: returns messages with `sort_key > afterCursor` in ascending order (`sort_key ASC`).
   * - `beforeCursor`: returns up to `limit` messages strictly older (`sort_key < beforeCursor`) in ascending chronological order.
   * - default: returns the latest `limit` messages in ascending chronological order.
   */
  const listMessages = (options: {
    channelId?: string | null;
    afterCursor?: string;
    beforeCursor?: string;
    limit?: number;
  } = {}): { messages: GroupMessageRecord[]; hasMore: boolean } => {
    const db = resolveDb();
    const limit = clampLimit(options.limit);
    const scopedChannelId = options.channelId === null
      ? null
      : options.channelId !== undefined
        ? normalizeChannelId(options.channelId)
        : null;

    const afterCursor = options.afterCursor?.trim();
    if (afterCursor) {
      const rows = scopedChannelId
        ? (db
            .prepare(
              'SELECT * FROM group_messages WHERE channel_id = ? AND deleted_at IS NULL AND sort_key > ? ORDER BY sort_key ASC, id ASC LIMIT ?',
            )
            .all(scopedChannelId, afterCursor, limit + 1) as GroupMessageRow[])
        : (db
            .prepare('SELECT * FROM group_messages WHERE deleted_at IS NULL AND sort_key > ? ORDER BY sort_key ASC, id ASC LIMIT ?')
            .all(afterCursor, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).map(mapMessageRow),
        hasMore,
      };
    }

    const beforeCursor = options.beforeCursor?.trim();
    if (beforeCursor) {
      const rows = scopedChannelId
        ? (db
            .prepare(
              'SELECT * FROM group_messages WHERE channel_id = ? AND deleted_at IS NULL AND sort_key < ? ORDER BY sort_key DESC, id DESC LIMIT ?',
            )
            .all(scopedChannelId, beforeCursor, limit + 1) as GroupMessageRow[])
        : (db
            .prepare('SELECT * FROM group_messages WHERE deleted_at IS NULL AND sort_key < ? ORDER BY sort_key DESC, id DESC LIMIT ?')
            .all(beforeCursor, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).reverse().map(mapMessageRow),
        hasMore,
      };
    }

    const rows = scopedChannelId
      ? (db
          .prepare('SELECT * FROM group_messages WHERE channel_id = ? AND deleted_at IS NULL ORDER BY sort_key DESC, id DESC LIMIT ?')
          .all(scopedChannelId, limit + 1) as GroupMessageRow[])
      : (db
          .prepare('SELECT * FROM group_messages WHERE deleted_at IS NULL ORDER BY sort_key DESC, id DESC LIMIT ?')
          .all(limit + 1) as GroupMessageRow[]);
    const hasMore = rows.length > limit;
    return {
      messages: rows.slice(0, limit).reverse().map(mapMessageRow),
      hasMore,
    };
  };

  /**
   * Loads a contiguous chronological window centered around `aroundMsgUid` inside `channelId`
   * so the UI can jump directly to a searched historical message without paging from the tail.
   */
  const listMessagesAroundUid = (options: {
    channelId: string;
    aroundMsgUid: string;
    limit?: number;
  }): {
    anchor: GroupMessageRecord;
    messages: GroupMessageRecord[];
    hasMoreBefore: boolean;
    hasMoreAfter: boolean;
  } | null => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const cleanUid = options.aroundMsgUid.trim();
    if (!cleanUid) return null;

    const anchorRow = db
      .prepare('SELECT * FROM group_messages WHERE channel_id = ? AND msg_uid = ? AND deleted_at IS NULL LIMIT 1')
      .get(channelId, cleanUid) as GroupMessageRow | undefined;
    if (!anchorRow) return null;

    const limit = clampLimit(options.limit, 40, 200);
    const beforeBudget = Math.floor((limit - 1) / 2);
    const afterBudget = Math.max(0, limit - 1 - beforeBudget);

    const beforeRows = beforeBudget > 0
      ? (db
          .prepare(
            `SELECT * FROM group_messages
             WHERE channel_id = ?
               AND deleted_at IS NULL
               AND (sort_key < ? OR (sort_key = ? AND id < ?))
             ORDER BY sort_key DESC, id DESC
             LIMIT ?`,
          )
          .all(channelId, anchorRow.sort_key, anchorRow.sort_key, anchorRow.id, beforeBudget + 1) as GroupMessageRow[])
      : [];

    const afterRows = afterBudget > 0
      ? (db
          .prepare(
            `SELECT * FROM group_messages
             WHERE channel_id = ?
               AND deleted_at IS NULL
               AND (sort_key > ? OR (sort_key = ? AND id > ?))
             ORDER BY sort_key ASC, id ASC
             LIMIT ?`,
          )
          .all(channelId, anchorRow.sort_key, anchorRow.sort_key, anchorRow.id, afterBudget + 1) as GroupMessageRow[])
      : [];

    const hasMoreBefore = beforeRows.length > beforeBudget;
    const hasMoreAfter = afterRows.length > afterBudget;
    const combined = [
      ...beforeRows.slice(0, beforeBudget).reverse(),
      anchorRow,
      ...afterRows.slice(0, afterBudget),
    ].map(mapMessageRow);

    return {
      anchor: mapMessageRow(anchorRow),
      messages: combined,
      hasMoreBefore,
      hasMoreAfter,
    };
  };

  /**
   * Searches messages across an explicit caller-authorized list of `channelIds` with strict SQL
   * `LIKE ... ESCAPE '\'` wildcard escaping, optional sender/media/time filters, pagination
   * (`limit <= 50`), and per-channel hit aggregation for global sidebar summaries.
   */
  const searchMessages = (options: SearchGroupMessagesDbOptions): SearchGroupMessagesDbResult => {
    const allowedChannels = Array.from(
      new Set(options.channelIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (allowedChannels.length === 0) {
      return { items: [], total: 0, hasMore: false, channelCounts: [] };
    }

    const db = resolveDb();
    const limit = clampLimit(options.limit, 20, 50);
    const offset =
      typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
        ? Math.floor(options.offset)
        : 0;
    const kind: GroupMessageSearchKind =
      options.kind === 'image' || options.kind === 'file' ? options.kind : 'all';

    const placeholders = allowedChannels.map(() => '?').join(', ');
    const clauses: string[] = [`channel_id IN (${placeholders})`, 'deleted_at IS NULL'];
    const params: unknown[] = [...allowedChannels];

    const cleanQuery = options.query?.trim() || '';
    if (cleanQuery) {
      const escapedPattern = `%${escapeSqlLikePattern(cleanQuery.toLowerCase())}%`;
      clauses.push(
        `(
          LOWER(content) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(background, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(conclusion, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(attachments_json, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(artifacts_json, '')) LIKE ? ESCAPE '\\'
        )`,
      );
      params.push(escapedPattern, escapedPattern, escapedPattern, escapedPattern, escapedPattern);
    }

    const cleanSender = options.sender?.trim() || '';
    if (cleanSender) {
      const lowerSender = cleanSender.toLowerCase();
      if (lowerSender === USER_GLOBAL_ID || lowerSender === 'user') {
        clauses.push("sender_type = 'user'");
      } else {
        const senderPattern = `%${escapeSqlLikePattern(lowerSender)}%`;
        clauses.push(
          `(LOWER(sender_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(agent_id, '')) = ? OR LOWER(COALESCE(task_id, '')) = ?)`,
        );
        params.push(senderPattern, lowerSender, lowerSender);
      }
    }

    if (kind !== 'all') {
      clauses.push("(attachments_json <> '[]' OR artifacts_json <> '[]')");
    }

    const cleanFrom = options.from?.trim() || '';
    if (cleanFrom) {
      clauses.push('created_at >= ?');
      params.push(cleanFrom);
    }

    const cleanTo = options.to?.trim() || '';
    if (cleanTo) {
      clauses.push('created_at <= ?');
      params.push(cleanTo);
    }

    const rows = db
      .prepare(
        `SELECT * FROM group_messages
         WHERE ${clauses.join(' AND ')}
         ORDER BY sort_key DESC, id DESC`,
      )
      .all(...params) as GroupMessageRow[];

    const matched: GroupMessageRecord[] = [];
    const summaryMap = new Map<string, SearchGroupMessagesChannelCount>();

    for (const row of rows) {
      const mapped = mapMessageRow(row);
      if (!matchesSearchMediaKind(mapped, kind)) continue;
      matched.push(mapped);
      const existing = summaryMap.get(mapped.channelId);
      if (!existing) {
        summaryMap.set(mapped.channelId, {
          channelId: mapped.channelId,
          matchCount: 1,
          latestPreview: buildMessagePreview(mapped) ?? '',
          latestCreatedAt: mapped.createdAt,
          latestSortKey: mapped.sortKey,
        });
      } else {
        existing.matchCount += 1;
      }
    }

    const total = matched.length;
    const items = matched.slice(offset, offset + limit);
    const hasMore = offset + items.length < total;
    const channelCounts = Array.from(summaryMap.values()).sort((a, b) =>
      b.latestSortKey.localeCompare(a.latestSortKey),
    );

    return {
      items,
      total,
      hasMore,
      channelCounts,
    };
  };

  const getLatestSortKey = (channelId?: string | null): string => {
    const db = resolveDb();
    if (channelId) {
      const row = db
        .prepare("SELECT COALESCE(MAX(sort_key), '') AS latest_key FROM group_messages WHERE channel_id = ? AND deleted_at IS NULL")
        .get(normalizeChannelId(channelId)) as { latest_key: string } | undefined;
      return row?.latest_key ?? '';
    }
    const row = db
      .prepare("SELECT COALESCE(MAX(sort_key), '') AS latest_key FROM group_messages WHERE deleted_at IS NULL")
      .get() as { latest_key: string } | undefined;
    return row?.latest_key ?? '';
  };

  const countChannelMessages = (options: {
    channelId: string;
    afterCursor?: string;
    beforeCursor?: string;
    excludeSenderTypes?: GroupMessageSenderType[];
  }): number => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const clauses: string[] = ['channel_id = ?', 'deleted_at IS NULL'];
    const params: unknown[] = [channelId];

    if (options.afterCursor?.trim()) {
      clauses.push('sort_key > ?');
      params.push(options.afterCursor.trim());
    }
    if (options.beforeCursor?.trim()) {
      clauses.push('sort_key < ?');
      params.push(options.beforeCursor.trim());
    }
    const excluded = options.excludeSenderTypes ?? [];
    if (excluded.length > 0) {
      clauses.push(`sender_type NOT IN (${excluded.map(() => '?').join(', ')})`);
      params.push(...excluded);
    }

    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM group_messages WHERE ${clauses.join(' AND ')}`)
      .get(...params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  };

  const getCursor = (readerId: string, channelId?: string | null): GroupCursorRecord => {
    const normalizedReader = readerId.trim();
    const normalizedChannel = normalizeChannelId(channelId);
    const row = resolveDb()
      .prepare(
        `SELECT reader_id, channel_id, last_read_sort_key, updated_hlc
         FROM replicated_read_cursors
         WHERE reader_id = ? AND channel_id = ?`,
      )
      .get(normalizedReader, normalizedChannel) as
      | { reader_id: string; channel_id: string; last_read_sort_key: string; updated_hlc: string }
      | undefined;
    if (!row) {
      return {
        readerId: normalizedReader,
        channelId: normalizedChannel,
        lastReadSortKey: '',
        updatedHlc: '',
      };
    }
    return {
      readerId: row.reader_id,
      channelId: row.channel_id,
      lastReadSortKey: row.last_read_sort_key,
      updatedHlc: row.updated_hlc,
    };
  };

  /** Max-CRDT monotonic read cursor update on `replicated_read_cursors`. */
  const setCursor = (
    readerId: string,
    lastReadSortKey: string,
    channelId?: string | null,
    updatedHlc = '',
  ): GroupCursorRecord => {
    const db = resolveDb();
    const normalizedReader = readerId.trim();
    const normalizedChannel = normalizeChannelId(channelId);
    const cleanKey = lastReadSortKey.trim();
    if (cleanKey) {
      db.prepare(
        `INSERT INTO replicated_read_cursors (reader_id, channel_id, last_read_sort_key, updated_hlc)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(reader_id, channel_id) DO UPDATE SET
           last_read_sort_key = CASE
             WHEN excluded.last_read_sort_key > replicated_read_cursors.last_read_sort_key
               THEN excluded.last_read_sort_key
             ELSE replicated_read_cursors.last_read_sort_key
           END,
           updated_hlc = CASE
             WHEN excluded.last_read_sort_key > replicated_read_cursors.last_read_sort_key
               THEN excluded.updated_hlc
             ELSE replicated_read_cursors.updated_hlc
           END`,
      ).run(normalizedReader, normalizedChannel, cleanKey, updatedHlc);
    }
    return getCursor(normalizedReader, normalizedChannel);
  };

  const countUnread = (
    readerId: string,
    options: {
      channelId?: string | null;
      excludeSenderTypes?: GroupMessageSenderType[];
      excludeSelf?: boolean;
    } = {},
  ): number => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const normalizedReader = readerId.trim();
    const cursor = getCursor(normalizedReader, channelId);
    const excluded = options.excludeSenderTypes ?? [];
    const parsedAgent = normalizedReader !== USER_GLOBAL_ID && options.excludeSelf !== false
      ? parseCanonicalAgentKey(normalizedReader)
      : null;

    const clauses: string[] = ['channel_id = ?', 'deleted_at IS NULL', 'sort_key > ?'];
    const params: unknown[] = [channelId, cursor.lastReadSortKey];

    if (excluded.length > 0) {
      clauses.push(`sender_type NOT IN (${excluded.map(() => '?').join(', ')})`);
      params.push(...excluded);
    }
    if (parsedAgent) {
      clauses.push(
        "NOT (sender_type IN ('owner', 'member') AND node_id = ? AND COALESCE(NULLIF(agent_id, ''), task_id) = ?)",
      );
      params.push(parsedAgent.peerId, parsedAgent.agentId);
    }

    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM group_messages WHERE ${clauses.join(' AND ')}`)
      .get(...params) as { count: number };
    return Number(row?.count ?? 0);
  };

  /**
   * Exact v3.0.0 global unread formula:
   * Sum of unread messages across ALL channels that are:
   * - owned by `allowedPeerIds` (self + paired peers, including offline ones),
   * - non-deleted, non-archived, and non-hidden (`hidden = 0`).
   */
  const countTotalUnread = (
    readerId: string,
    options: {
      excludeSenderTypes?: GroupMessageSenderType[];
      allowedPeerIds?: ReadonlySet<string>;
    } = {},
  ): number => {
    ensureDefaultGroupChannel();
    const db = resolveDb();
    const normalizedReader = readerId.trim();
    const excluded = options.excludeSenderTypes ?? [];
    const statusMap = loadReplicatedTaskStatusMap(db);
    const channels = db
      .prepare('SELECT * FROM group_channels WHERE deleted_at IS NULL AND hidden = 0')
      .all() as GroupChannelRow[];

    let total = 0;
    for (const row of channels) {
      const channel = resolveChannelWithLiveStatus(db, row, statusMap);
      if (channel.projectStatus === 'archived') continue;
      if (options.allowedPeerIds && !isChannelOwnedByAllowedPeers(channel, options.allowedPeerIds)) {
        continue;
      }
      total += countUnread(normalizedReader, {
        channelId: channel.id,
        excludeSenderTypes: excluded,
      });
    }
    return total;
  };

  const listUnreadForReader = (
    readerId: string,
    options: {
      channelId?: string | null;
      excludeSenderTypes?: GroupMessageSenderType[];
      excludeSenderTaskId?: string | null;
      excludeSenderNodeId?: string | null;
      limit?: number;
    } = {},
  ): GroupMessageRecord[] => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const cursor = getCursor(readerId, channelId);
    const limit = clampLimit(options.limit, 50, 200);
    const excluded = options.excludeSenderTypes ?? [];
    const excludeTask = options.excludeSenderTaskId?.trim() || null;
    const excludeNode = options.excludeSenderNodeId?.trim() || null;

    const clauses: string[] = ['channel_id = ?', 'deleted_at IS NULL', 'sort_key > ?'];
    const params: unknown[] = [channelId, cursor.lastReadSortKey];

    if (excluded.length > 0) {
      clauses.push(`sender_type NOT IN (${excluded.map(() => '?').join(', ')})`);
      params.push(...excluded);
    }
    if (excludeTask && excludeNode) {
      clauses.push("NOT (task_id = ? AND node_id = ? AND sender_type IN ('owner', 'member'))");
      params.push(excludeTask, excludeNode);
    } else if (excludeTask) {
      clauses.push("NOT (task_id = ? AND sender_type IN ('owner', 'member'))");
      params.push(excludeTask);
    }

    const rows = db
      .prepare(`SELECT * FROM group_messages WHERE ${clauses.join(' AND ')} ORDER BY sort_key ASC LIMIT ?`)
      .all(...params, limit) as GroupMessageRow[];
    return rows.map(mapMessageRow);
  };

  const buildChannelSummary = (
    channel: GroupChannelRecordWithWave3,
    userReaderId: string,
  ): GroupChannelSummaryWithWave3 => {
    const latestRow = resolveDb()
      .prepare('SELECT * FROM group_messages WHERE channel_id = ? AND deleted_at IS NULL ORDER BY sort_key DESC LIMIT 1')
      .get(channel.id) as GroupMessageRow | undefined;
    const latestMessage = latestRow ? mapMessageRow(latestRow) : null;
    const normalizedReader = userReaderId.trim();
    const isBossReader = normalizedReader === USER_GLOBAL_ID;
    const unreadCount = countUnread(normalizedReader, {
      channelId: channel.id,
      excludeSenderTypes: isBossReader ? ['user', 'system'] : ['system'],
    });

    return {
      ...channel,
      lastMessageSortKey: latestMessage?.sortKey ?? null,
      lastMessagePreview: buildMessagePreview(latestMessage),
      lastMessageAt: latestMessage?.createdAt ?? null,
      lastSenderName: latestMessage?.senderName ?? null,
      ...(latestMessage
        ? {
            lastSenderType: latestMessage.senderType,
            lastSenderNodeId: latestMessage.nodeId,
            lastSenderAgentId: latestMessage.agentId ?? null,
            lastSenderSessionId: latestMessage.sessionId ?? null,
            lastSenderTaskId: latestMessage.taskId ?? null,
          }
        : {}),
      unreadCount,
    };
  };

  const getChannelSummary = (
    channelId: string,
    userReaderId = USER_GLOBAL_ID,
  ): GroupChannelSummaryWithWave3 | null => {
    const channel = getChannelById(channelId);
    if (!channel) return null;
    return buildChannelSummary(channel, userReaderId);
  };

  const listChannelsWithSummaries = (
    userReaderId = USER_GLOBAL_ID,
    options: {
      allowedPeerIds?: ReadonlySet<string>;
      includeHidden?: boolean;
    } = {},
  ): GroupChannelSummary[] => {
    ensureDefaultGroupChannel();
    const db = resolveDb();
    const normalizedReader = userReaderId.trim();
    const statusMap = loadReplicatedTaskStatusMap(db);

    type ChannelSummaryJoinedRow = GroupChannelRow & {
      latest_msg_sort_key: string | null;
      latest_msg_content: string | null;
      latest_msg_conclusion: string | null;
      latest_msg_background: string | null;
      latest_msg_created_at: string | null;
      latest_msg_sender_name: string | null;
      latest_msg_sender_type: GroupMessageSenderType | null;
      latest_msg_node_id: string | null;
      latest_msg_agent_id: string | null;
      latest_msg_session_id: string | null;
      latest_msg_task_id: string | null;
      unread_count: number;
    };

    const hiddenClause = options.includeHidden ? '' : 'AND c.hidden = 0';
    const isBossReader = normalizedReader === USER_GLOBAL_ID;
    const parsedAgent = !isBossReader ? parseCanonicalAgentKey(normalizedReader) : null;
    const unreadFilterClauses: string[] = [
      'm.deleted_at IS NULL',
      "m.sort_key > COALESCE(rc.last_read_sort_key, '')",
      isBossReader ? "m.sender_type NOT IN ('user', 'system')" : "m.sender_type != 'system'",
    ];
    const queryParams: unknown[] = [normalizedReader];
    if (parsedAgent) {
      unreadFilterClauses.push(
        "NOT (m.sender_type IN ('owner', 'member') AND m.node_id = ? AND COALESCE(NULLIF(m.agent_id, ''), m.task_id) = ?)",
      );
      queryParams.push(parsedAgent.peerId, parsedAgent.agentId);
    }
    const rows = db
      .prepare(`
        WITH latest_ranked AS (
          SELECT
            msg_uid,
            channel_id,
            ROW_NUMBER() OVER (
              PARTITION BY channel_id
              ORDER BY sort_key DESC
            ) AS rn
          FROM group_messages
          WHERE deleted_at IS NULL
        ),
        latest_uids AS (
          SELECT channel_id, msg_uid
          FROM latest_ranked
          WHERE rn = 1
        ),
        unread_counts AS (
          SELECT
            m.channel_id,
            COUNT(*) AS unread_count
          FROM group_messages m
          LEFT JOIN replicated_read_cursors rc
            ON rc.reader_id = ? AND rc.channel_id = m.channel_id
          WHERE ${unreadFilterClauses.join('\n            AND ')}
          GROUP BY m.channel_id
        )
        SELECT
          c.*,
          lm.sort_key AS latest_msg_sort_key,
          lm.content AS latest_msg_content,
          lm.conclusion AS latest_msg_conclusion,
          lm.background AS latest_msg_background,
          lm.created_at AS latest_msg_created_at,
          lm.sender_name AS latest_msg_sender_name,
          lm.sender_type AS latest_msg_sender_type,
          lm.node_id AS latest_msg_node_id,
          lm.agent_id AS latest_msg_agent_id,
          lm.session_id AS latest_msg_session_id,
          lm.task_id AS latest_msg_task_id,
          COALESCE(u.unread_count, 0) AS unread_count
        FROM group_channels c
        LEFT JOIN latest_uids lu ON lu.channel_id = c.id
        LEFT JOIN group_messages lm ON lm.msg_uid = lu.msg_uid
        LEFT JOIN unread_counts u ON u.channel_id = c.id
        WHERE c.deleted_at IS NULL ${hiddenClause}
      `)
      .all(...queryParams) as ChannelSummaryJoinedRow[];

    const summaries: GroupChannelSummary[] = [];
    for (const row of rows) {
      const channel = resolveChannelWithLiveStatus(db, row, statusMap);
      if (options.allowedPeerIds && !isChannelOwnedByAllowedPeers(channel, options.allowedPeerIds)) {
        continue;
      }
      summaries.push({
        ...channel,
        lastMessageSortKey: row.latest_msg_sort_key ?? null,
        lastMessagePreview: row.latest_msg_sort_key !== null
          ? buildMessagePreviewFromFields(
              row.latest_msg_content,
              row.latest_msg_conclusion,
              row.latest_msg_background,
            )
          : null,
        lastMessageAt: row.latest_msg_created_at ?? null,
        lastSenderName: row.latest_msg_sender_name ?? null,
        ...(row.latest_msg_sort_key !== null && row.latest_msg_sender_type
          ? {
              lastSenderType: row.latest_msg_sender_type,
              lastSenderNodeId: row.latest_msg_node_id ?? '',
              lastSenderAgentId: row.latest_msg_agent_id?.trim() || null,
              lastSenderSessionId: row.latest_msg_session_id?.trim() || null,
              lastSenderTaskId: row.latest_msg_task_id?.trim() || null,
            }
          : {}),
        unreadCount: Number(row.unread_count ?? 0),
      });
    }

    return summaries.sort((a, b) => {
      if (a.id === MAIN_GROUP_CHANNEL_ID) return -1;
      if (b.id === MAIN_GROUP_CHANNEL_ID) return 1;
      const aKey = a.lastMessageSortKey ?? '';
      const bKey = b.lastMessageSortKey ?? '';
      if (aKey !== bKey) return aKey < bKey ? 1 : -1;
      const aTime = Date.parse(a.lastMessageAt ?? a.updatedAt) || 0;
      const bTime = Date.parse(b.lastMessageAt ?? b.updatedAt) || 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  };

  const listMemberActivityStats = (options?: { nodeId?: string }): GroupMemberActivityStat[] => {
    const db = resolveDb();
    const nodeId = options?.nodeId?.trim();
    type ActivityRow = {
      node_id: string;
      task_id: string;
      session_id: string | null;
      last_message_at: string;
      message_count: number;
    };

    const rows = nodeId
      ? (db
          .prepare(`
            SELECT
              node_id,
              task_id,
              NULLIF(TRIM(COALESCE(session_id, '')), '') AS session_id,
              MAX(created_at) AS last_message_at,
              COUNT(*) AS message_count
            FROM group_messages
            WHERE deleted_at IS NULL
              AND task_id IS NOT NULL
              AND TRIM(task_id) != ''
              AND node_id = ?
            GROUP BY node_id, task_id, NULLIF(TRIM(COALESCE(session_id, '')), '')
          `)
          .all(nodeId) as ActivityRow[])
      : (db
          .prepare(`
            SELECT
              node_id,
              task_id,
              NULLIF(TRIM(COALESCE(session_id, '')), '') AS session_id,
              MAX(created_at) AS last_message_at,
              COUNT(*) AS message_count
            FROM group_messages
            WHERE deleted_at IS NULL
              AND task_id IS NOT NULL
              AND TRIM(task_id) != ''
            GROUP BY node_id, task_id, NULLIF(TRIM(COALESCE(session_id, '')), '')
          `)
          .all() as ActivityRow[]);

    return rows.map((row) => ({
      nodeId: row.node_id,
      taskId: row.task_id,
      sessionId: row.session_id,
      lastMessageAt: row.last_message_at,
      messageCount: Number(row.message_count ?? 0),
    }));
  };

  type ChannelHistoricalSenderRecord = {
    channelId: string;
    senderType: GroupMessageSenderType;
    senderName: string;
    nodeId: string;
    nodeName: string;
    taskId: string | null;
    taskTitle: string | null;
    agentId: string | null;
    sessionId: string | null;
  };

  const listHistoricalSendersByChannelIds = (
    channelIds: ReadonlyArray<string>,
  ): Map<string, ChannelHistoricalSenderRecord[]> => {
    const result = new Map<string, ChannelHistoricalSenderRecord[]>();
    const normalizedIds = [...new Set(channelIds.map((id) => id.trim()).filter(Boolean))];
    if (normalizedIds.length === 0) return result;
    const db = resolveDb();
    const placeholders = normalizedIds.map(() => '?').join(', ');
    type HistoricalSenderRow = {
      channel_id: string;
      sender_type: GroupMessageSenderType;
      sender_name: string;
      node_id: string;
      node_name: string;
      task_id: string | null;
      task_title: string | null;
      agent_id: string | null;
      session_id: string | null;
    };
    const rows = db
      .prepare(`
        SELECT
          m.channel_id,
          m.sender_type,
          m.sender_name,
          m.node_id,
          m.node_name,
          m.task_id,
          m.task_title,
          m.agent_id,
          m.session_id
        FROM group_messages m
        INNER JOIN (
          SELECT MAX(sort_key) AS max_sort_key, channel_id
          FROM group_messages
          WHERE channel_id IN (${placeholders})
            AND deleted_at IS NULL
            AND sender_type IN ('owner', 'member')
          GROUP BY
            channel_id,
            node_id,
            COALESCE(
              NULLIF(TRIM(agent_id), ''),
              NULLIF(TRIM(session_id), ''),
              NULLIF(TRIM(task_id), ''),
              sender_name
            )
        ) latest ON latest.channel_id = m.channel_id AND latest.max_sort_key = m.sort_key
        WHERE m.deleted_at IS NULL
        ORDER BY m.sort_key DESC
      `)
      .all(...normalizedIds) as HistoricalSenderRow[];

    for (const row of rows) {
      const list = result.get(row.channel_id) ?? [];
      list.push({
        channelId: row.channel_id,
        senderType: row.sender_type,
        senderName: row.sender_name,
        nodeId: row.node_id,
        nodeName: row.node_name,
        taskId: row.task_id?.trim() || null,
        taskTitle: row.task_title?.trim() || null,
        agentId: row.agent_id?.trim() || null,
        sessionId: row.session_id?.trim() || null,
      });
      result.set(row.channel_id, list);
    }
    return result;
  };

  const listChannelHistoricalSenders = (channelId: string): ChannelHistoricalSenderRecord[] => {
    const normalized = normalizeChannelId(channelId);
    return listHistoricalSendersByChannelIds([normalized]).get(normalized) ?? [];
  };

  return {
    ensureDefaultGroupChannel,
    getChannelById,
    findProjectChannel,
    upsertChannel,
    updateChannelAvatar,
    setChannelHidden,
    setChannelAutoWakePause,
    setChannelDefaultResponder,
    setMessageDeliveryMode,
    stripSessionIdsFromChannelParticipants,
    listChannels,
    touchChannel,
    getChannelSummary,
    listChannelsWithSummaries,
    insertMessage,
    getMessageByUid,
    softDeleteMessage,
    listMessages,
    listMessagesAroundUid,
    searchMessages,
    getLatestSortKey,
    countChannelMessages,
    getCursor,
    setCursor,
    countUnread,
    countTotalUnread,
    listUnreadForReader,
    listMemberActivityStats,
    listChannelHistoricalSenders,
    listHistoricalSendersByChannelIds,
  };
}

/** Shared SQLite repository for group chat channels, messages, and Max-CRDT read cursors. */
export const groupChatDb = createGroupChatRepository();

export type GroupChatRepository = ReturnType<typeof createGroupChatRepository>;
