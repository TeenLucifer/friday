import crypto from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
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
  created_at: string;
  updated_at: string;
};

type GroupMessageRow = {
  id: number;
  msg_uid: string;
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
  created_at: string;
};

type GroupCursorRow = {
  reader_id: string;
  last_message_id: number;
  updated_at: string;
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

function normalizeStringArray(values: string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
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
      const nodeId = typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : 'local';
      const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : key;
      if (!key || !kind) continue;
      results.push({
        key,
        kind,
        nodeId,
        ...(typeof rec.nodeName === 'string' && rec.nodeName.trim() ? { nodeName: rec.nodeName.trim() } : {}),
        ...(typeof rec.taskId === 'string' && rec.taskId.trim() ? { taskId: rec.taskId.trim() } : {}),
        ...(typeof rec.taskTitle === 'string' && rec.taskTitle.trim() ? { taskTitle: rec.taskTitle.trim() } : {}),
        ...(typeof rec.sessionId === 'string' && rec.sessionId.trim() ? { sessionId: rec.sessionId.trim() } : {}),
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

function normalizeParticipants(participants: GroupChannelParticipant[] | undefined): GroupChannelParticipant[] {
  if (!Array.isArray(participants)) return [];
  const byKey = new Map<string, GroupChannelParticipant>();
  for (const item of participants) {
    const key = item.key?.trim();
    if (!key) continue;
    byKey.set(key, {
      key,
      kind: item.kind,
      nodeId: item.nodeId?.trim() || 'local',
      ...(item.nodeName?.trim() ? { nodeName: item.nodeName.trim() } : {}),
      ...(item.taskId?.trim() ? { taskId: item.taskId.trim() } : {}),
      ...(item.taskTitle?.trim() ? { taskTitle: item.taskTitle.trim() } : {}),
      ...(item.sessionId?.trim() ? { sessionId: item.sessionId.trim() } : {}),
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

function parseLegacyProjectChannelId(
  channelId: string,
): { projectNodeId: string; projectId: string } | null {
  if (!channelId.startsWith('project:')) return null;
  const rest = channelId.slice('project:'.length);
  const sepIndex = rest.indexOf(':');
  if (sepIndex <= 0) return null;
  const projectNodeId = rest.slice(0, sepIndex).trim();
  const projectId = rest.slice(sepIndex + 1).trim();
  if (!projectNodeId || !projectId) return null;
  return { projectNodeId, projectId };
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mapChannelRow(
  row: GroupChannelRow,
  localProjectStatusMap?: ReadonlyMap<string, WorkbenchTaskStatus>,
): GroupChannelRecord {
  const projectNodeId = row.project_node_id?.trim() || null;
  const projectId = row.project_id?.trim() || null;
  const legacyRef = !projectId ? parseLegacyProjectChannelId(row.id) : null;
  const resolvedNodeId = projectNodeId ?? legacyRef?.projectNodeId ?? null;
  const resolvedProjectId = projectId ?? legacyRef?.projectId ?? null;
  const liveLocalStatus =
    resolvedProjectId && (!resolvedNodeId || resolvedNodeId === 'local')
      ? (localProjectStatusMap?.get(resolvedProjectId) ?? null)
      : null;
  const projectStatus = liveLocalStatus ?? normalizeProjectStatus(row.project_status);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    avatar: row.avatar ?? null,
    projectNodeId,
    projectId,
    projectStatus,
    participants: parseParticipantsJson(row.participants_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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
        if (!filename || !url) continue;
        results.push({
          kind: 'image',
          filename,
          url,
          name,
          ...(typeof rec.nodeId === 'string' && rec.nodeId.trim() ? { nodeId: rec.nodeId.trim() } : {}),
          ...(typeof rec.originalPath === 'string' && rec.originalPath.trim() ? { originalPath: rec.originalPath.trim() } : {}),
        });
      } else if (rec.kind === 'file') {
        const nodeId = typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : 'local';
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

function mapMessageRow(row: GroupMessageRow): GroupMessageRecord {
  const avatarPokemonId = normalizeStoredPokemonId(row.avatar_pokemon_id);
  return {
    id: row.id,
    msgUid: row.msg_uid,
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
    createdAt: row.created_at,
  };
}

function clampLimit(limit: number | undefined, fallback = 50, max = 200): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

function normalizeChannelId(channelId?: string | null): string {
  const trimmed = channelId?.trim();
  return trimmed || MAIN_GROUP_CHANNEL_ID;
}

/**
 * Resolves the persisted `group_cursors.reader_id` key for `(readerId, channelId)`.
 * Keeps `'group'` mapped directly to `readerId` for full backward compatibility with
 * legacy `user:local` and `owner:_friday` cursor rows.
 */
export function resolveChannelCursorKey(readerId: string, channelId?: string | null): string {
  const normalizedReader = readerId.trim();
  const normalizedChannel = normalizeChannelId(channelId);
  if (normalizedChannel === MAIN_GROUP_CHANNEL_ID) {
    return normalizedReader;
  }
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

const channelColumnsCache = new WeakMap<Database, Set<string>>();
const messageColumnsCache = new WeakMap<Database, Set<string>>();
const existingTablesCache = new WeakMap<Database, Set<string>>();

/**
 * Creates a group-chat SQLite repository bound to a database accessor.
 * Exported through the database barrel for `group-chat` service production use and isolated DB tests.
 */
export function createGroupChatRepository(resolveDb: () => Database = getConnection) {
  let lastGeneratedCreatedAtMs = 0;
  const nextLocalCreatedAtIso = (): string => {
    const nowMs = Date.now();
    const monotonicMs = nowMs > lastGeneratedCreatedAtMs ? nowMs : lastGeneratedCreatedAtMs + 1;
    lastGeneratedCreatedAtMs = monotonicMs;
    return new Date(monotonicMs).toISOString();
  };

  const getChannelColumnNames = (db: Database): Set<string> => {
    const cached = channelColumnsCache.get(db);
    if (cached) return cached;
    const cols = db.prepare('PRAGMA table_info(group_channels)').all() as Array<{ name: string }>;
    const set = new Set(cols.map((col) => col.name));
    // Cache once the fully migrated column set is present so hot paths never re-run PRAGMA table_info,
    // while pre-migration legacy DBs still observe newly added columns if migrated later on the same handle.
    if (set.has('avatar') && set.has('project_node_id') && set.has('project_id') && set.has('project_status')) {
      channelColumnsCache.set(db, set);
    }
    return set;
  };

  const hasChannelAvatarColumn = (db: Database): boolean =>
    getChannelColumnNames(db).has('avatar');

  const hasChannelProjectRefColumns = (db: Database): boolean => {
    const cols = getChannelColumnNames(db);
    return cols.has('project_node_id') && cols.has('project_id');
  };

  const getMessageColumnNames = (db: Database): Set<string> => {
    const cached = messageColumnsCache.get(db);
    if (cached && cached.has('agent_id') && cached.has('avatar_pokemon_id')) return cached;
    const cols = db.prepare('PRAGMA table_info(group_messages)').all() as Array<{ name: string }>;
    const set = new Set(cols.map((col) => col.name));
    if (set.has('agent_id') && set.has('avatar_pokemon_id')) {
      messageColumnsCache.set(db, set);
    }
    return set;
  };

  const hasMessageAgentIdColumn = (db: Database): boolean => getMessageColumnNames(db).has('agent_id');
  const hasMessageAvatarPokemonIdColumn = (db: Database): boolean =>
    getMessageColumnNames(db).has('avatar_pokemon_id');

  const hasTable = (db: Database, tableName: string): boolean => {
    let known = existingTablesCache.get(db);
    if (known?.has(tableName)) {
      return true;
    }
    const exists = Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName),
    );
    if (exists) {
      if (!known) {
        known = new Set<string>();
        existingTablesCache.set(db, known);
      }
      known.add(tableName);
    }
    return exists;
  };

  const loadLocalProjectStatusMap = (db: Database): Map<string, WorkbenchTaskStatus> => {
    const map = new Map<string, WorkbenchTaskStatus>();
    if (!hasTable(db, 'workbench_tasks')) return map;
    const rows = db
      .prepare("SELECT id, status FROM workbench_tasks WHERE node_id = 'local'")
      .all() as Array<{ id: string; status: string }>;
    for (const row of rows) {
      const status = normalizeProjectStatus(row.status);
      if (status) {
        map.set(row.id, status);
      }
    }
    return map;
  };

  const mapChannelRowWithLiveStatus = (
    db: Database,
    row: GroupChannelRow,
    localProjectStatusMap?: ReadonlyMap<string, WorkbenchTaskStatus>,
  ): GroupChannelRecord => {
    if (localProjectStatusMap) {
      return mapChannelRow(row, localProjectStatusMap);
    }
    const projectNodeId = row.project_node_id?.trim() || null;
    const projectId = row.project_id?.trim() || null;
    const legacyRef = !projectId ? parseLegacyProjectChannelId(row.id) : null;
    const resolvedNodeId = projectNodeId ?? legacyRef?.projectNodeId ?? null;
    const resolvedProjectId = projectId ?? legacyRef?.projectId ?? null;
    if (resolvedProjectId && (!resolvedNodeId || resolvedNodeId === 'local') && hasTable(db, 'workbench_tasks')) {
      const taskRow = db
        .prepare("SELECT status FROM workbench_tasks WHERE node_id = 'local' AND id = ? LIMIT 1")
        .get(resolvedProjectId) as { status?: string } | undefined;
      const liveStatus = normalizeProjectStatus(taskRow?.status);
      if (liveStatus) {
        return mapChannelRow(row, new Map([[resolvedProjectId, liveStatus]]));
      }
    }
    return mapChannelRow(row);
  };

  const ensureDefaultGroupChannel = (): void => {
    resolveDb()
      .prepare(`
        INSERT OR IGNORE INTO group_channels (id, kind, title, participants_json)
        VALUES (?, 'group', ?, '[]')
      `)
      .run(MAIN_GROUP_CHANNEL_ID, MAIN_GROUP_DEFAULT_TITLE);
  };

  const getChannelById = (channelId: string): GroupChannelRecord | null => {
    const normalizedId = normalizeChannelId(channelId);
    if (normalizedId === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM group_channels WHERE id = ?')
      .get(normalizedId) as GroupChannelRow | undefined;
    return row ? mapChannelRowWithLiveStatus(db, row) : null;
  };

  const findProjectChannel = (
    projectNodeId: string,
    projectId: string,
  ): GroupChannelRecord | null => {
    const cleanNodeId = projectNodeId.trim();
    const cleanProjectId = projectId.trim();
    if (!cleanNodeId || !cleanProjectId) return null;

    const db = resolveDb();
    if (hasChannelProjectRefColumns(db)) {
      const byRef = db
        .prepare(
          'SELECT * FROM group_channels WHERE project_node_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 1',
        )
        .get(cleanNodeId, cleanProjectId) as GroupChannelRow | undefined;
      if (byRef) {
        return mapChannelRowWithLiveStatus(db, byRef);
      }
    }

    const legacyId = `project:${cleanNodeId}:${cleanProjectId}`;
    const byLegacyId = db
      .prepare('SELECT * FROM group_channels WHERE id = ? LIMIT 1')
      .get(legacyId) as GroupChannelRow | undefined;
    return byLegacyId ? mapChannelRowWithLiveStatus(db, byLegacyId) : null;
  };

  const upsertChannel = (
    input: UpsertGroupChannelDbInput,
  ): { channel: GroupChannelRecord; created: boolean; projectStatusChanged: boolean } => {
    const db = resolveDb();
    const id = normalizeChannelId(input.id);
    const rawExistingRow = db
      .prepare('SELECT * FROM group_channels WHERE id = ?')
      .get(id) as GroupChannelRow | undefined;
    const existing = rawExistingRow ? mapChannelRowWithLiveStatus(db, rawExistingRow) : null;
    const prevStoredProjectStatus = normalizeProjectStatus(rawExistingRow?.project_status);
    const participants = normalizeParticipants(input.participants);
    const now = input.updatedAt?.trim() || new Date().toISOString();
    const createdAt = input.createdAt?.trim() || now;
    const title = input.title.trim() || (id === MAIN_GROUP_CHANNEL_ID ? MAIN_GROUP_DEFAULT_TITLE : id);

    const cols = getChannelColumnNames(db);
    const withAvatar = cols.has('avatar');
    const withProjectRef = cols.has('project_node_id') && cols.has('project_id');
    const withProjectStatus = cols.has('project_status');
    const legacyParsed = parseLegacyProjectChannelId(id);

    if (!existing) {
      const insertProjectNodeId = input.projectNodeId !== undefined
        ? (input.projectNodeId?.trim() || null)
        : (legacyParsed?.projectNodeId ?? null);
      const insertProjectId = input.projectId !== undefined
        ? (input.projectId?.trim() || null)
        : (legacyParsed?.projectId ?? null);
      const insertProjectStatus = input.projectStatus !== undefined
        ? normalizeProjectStatus(input.projectStatus)
        : null;

      const insertColumns = ['id', 'kind', 'title'];
      const insertValues: unknown[] = [id, input.kind, title];
      if (withAvatar) {
        insertColumns.push('avatar');
        insertValues.push(input.avatar ?? null);
      }
      if (withProjectRef) {
        insertColumns.push('project_node_id', 'project_id');
        insertValues.push(insertProjectNodeId, insertProjectId);
      }
      if (withProjectStatus) {
        insertColumns.push('project_status');
        insertValues.push(insertProjectStatus);
      }
      insertColumns.push('participants_json', 'created_at', 'updated_at');
      insertValues.push(JSON.stringify(participants), createdAt, now);

      const placeholders = insertColumns.map(() => '?').join(', ');
      db.prepare(`INSERT INTO group_channels (${insertColumns.join(', ')}) VALUES (${placeholders})`).run(
        ...insertValues,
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
      : (existing.projectNodeId ?? legacyParsed?.projectNodeId ?? null);
    const nextProjectId = input.projectId !== undefined
      ? (input.projectId?.trim() || null)
      : (existing.projectId ?? legacyParsed?.projectId ?? null);
    const nextProjectStatus = input.projectStatus !== undefined
      ? normalizeProjectStatus(input.projectStatus)
      : (existing.projectStatus ?? null);

    const setClauses = ['title = ?'];
    const updateValues: unknown[] = [nextTitle];
    if (withAvatar) {
      setClauses.push('avatar = ?');
      updateValues.push(nextAvatar);
    }
    if (withProjectRef) {
      setClauses.push('project_node_id = ?', 'project_id = ?');
      updateValues.push(nextProjectNodeId, nextProjectId);
    }
    if (withProjectStatus) {
      setClauses.push('project_status = ?');
      updateValues.push(nextProjectStatus);
    }
    setClauses.push('participants_json = ?', 'updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END');
    updateValues.push(JSON.stringify(mergedParticipants), now, now, id);

    db.prepare(`UPDATE group_channels SET ${setClauses.join(', ')} WHERE id = ?`).run(...updateValues);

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

  /**
   * Atomically migrates a channel ID (e.g., legacy `project:<nodeId>:<taskId>` -> immutable `project:<uuid>`)
   * across `group_channels`, `group_messages`, `group_cursors`, and (when present) `im_channel_bindings`
   * & `im_bridge_settings` inside a single SQLite transaction.
   */
  const renameChannelId = (
    oldChannelId: string,
    newChannelId: string,
    meta?: { projectNodeId?: string | null; projectId?: string | null },
  ): boolean => {
    const oldId = oldChannelId.trim();
    const newId = newChannelId.trim();
    if (!oldId || !newId) return false;

    const db = resolveDb();
    const withProjectRef = hasChannelProjectRefColumns(db);
    const withAvatar = hasChannelAvatarColumn(db);
    const nowIso = new Date().toISOString();

    const runTx = db.transaction((): boolean => {
      const oldRow = db
        .prepare('SELECT * FROM group_channels WHERE id = ?')
        .get(oldId) as GroupChannelRow | undefined;
      if (!oldRow) return false;

      const legacyParsed = parseLegacyProjectChannelId(oldId);
      const nextProjectNodeId = meta?.projectNodeId !== undefined
        ? (meta.projectNodeId?.trim() || null)
        : (oldRow.project_node_id?.trim() || legacyParsed?.projectNodeId || null);
      const nextProjectId = meta?.projectId !== undefined
        ? (meta.projectId?.trim() || null)
        : (oldRow.project_id?.trim() || legacyParsed?.projectId || null);

      if (oldId === newId) {
        if (withProjectRef && meta !== undefined) {
          db.prepare('UPDATE group_channels SET project_node_id = ?, project_id = ? WHERE id = ?').run(
            nextProjectNodeId,
            nextProjectId,
            oldId,
          );
          return true;
        }
        return false;
      }

      const targetRow = db
        .prepare('SELECT * FROM group_channels WHERE id = ?')
        .get(newId) as GroupChannelRow | undefined;

      if (!targetRow) {
        if (withProjectRef) {
          db.prepare(
            'UPDATE group_channels SET id = ?, project_node_id = ?, project_id = ? WHERE id = ?',
          ).run(newId, nextProjectNodeId, nextProjectId, oldId);
        } else {
          db.prepare('UPDATE group_channels SET id = ? WHERE id = ?').run(newId, oldId);
        }
      } else {
        // Merge metadata into existing target channel row and remove the old duplicate row.
        const mergedProjectNodeId = targetRow.project_node_id?.trim() || nextProjectNodeId;
        const mergedProjectId = targetRow.project_id?.trim() || nextProjectId;
        const mergedAvatar = targetRow.avatar ?? oldRow.avatar ?? null;
        const mergedProjectStatus = targetRow.project_status ?? oldRow.project_status ?? null;
        const withProjectStatus = getChannelColumnNames(db).has('project_status');
        if (withProjectRef && withAvatar && withProjectStatus) {
          db.prepare(`
            UPDATE group_channels
            SET project_node_id = ?,
                project_id = ?,
                avatar = ?,
                project_status = ?,
                updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
            WHERE id = ?
          `).run(
            mergedProjectNodeId,
            mergedProjectId,
            mergedAvatar,
            mergedProjectStatus,
            oldRow.updated_at,
            oldRow.updated_at,
            newId,
          );
        } else if (withProjectRef && withAvatar) {
          db.prepare(`
            UPDATE group_channels
            SET project_node_id = ?,
                project_id = ?,
                avatar = ?,
                updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
            WHERE id = ?
          `).run(mergedProjectNodeId, mergedProjectId, mergedAvatar, oldRow.updated_at, oldRow.updated_at, newId);
        } else if (withProjectRef) {
          db.prepare(`
            UPDATE group_channels
            SET project_node_id = ?,
                project_id = ?,
                updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
            WHERE id = ?
          `).run(mergedProjectNodeId, mergedProjectId, oldRow.updated_at, oldRow.updated_at, newId);
        }
        db.prepare('DELETE FROM group_channels WHERE id = ?').run(oldId);
      }

      db.prepare('UPDATE group_messages SET channel_id = ? WHERE channel_id = ?').run(newId, oldId);

      // Migrate per-channel cursor rows (`<readerId>@<oldChannelId>` -> `<readerId>@<newChannelId>`).
      const cursorSuffix = `@${oldId}`;
      const matchingCursors = db
        .prepare("SELECT reader_id, last_message_id, updated_at FROM group_cursors WHERE reader_id LIKE ? ESCAPE '\\'")
        .all(`%@${escapeSqlLikePattern(oldId)}`) as GroupCursorRow[];
      const upsertCursorStmt = db.prepare(`
        INSERT INTO group_cursors (reader_id, last_message_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(reader_id) DO UPDATE SET
          last_message_id = MAX(group_cursors.last_message_id, excluded.last_message_id),
          updated_at = CASE
            WHEN group_cursors.updated_at < excluded.updated_at THEN excluded.updated_at
            ELSE group_cursors.updated_at
          END
      `);
      const deleteCursorStmt = db.prepare('DELETE FROM group_cursors WHERE reader_id = ?');
      for (const cursorRow of matchingCursors) {
        if (!cursorRow.reader_id.endsWith(cursorSuffix)) continue;
        const nextCursorKey = `${cursorRow.reader_id.slice(0, -oldId.length)}${newId}`;
        upsertCursorStmt.run(nextCursorKey, cursorRow.last_message_id, cursorRow.updated_at || nowIso);
        deleteCursorStmt.run(cursorRow.reader_id);
      }

      // Migrate Feishu / IM channel bindings if the table exists.
      if (hasTable(db, 'im_channel_bindings')) {
        const oldBindings = db
          .prepare('SELECT id, platform FROM im_channel_bindings WHERE friday_channel_id = ?')
          .all(oldId) as Array<{ id: number; platform: string }>;
        for (const binding of oldBindings) {
          const conflictingTarget = db
            .prepare('SELECT id FROM im_channel_bindings WHERE platform = ? AND friday_channel_id = ? LIMIT 1')
            .get(binding.platform, newId) as { id: number } | undefined;
          if (conflictingTarget) {
            db.prepare('DELETE FROM im_channel_bindings WHERE id = ?').run(binding.id);
          } else {
            db.prepare(
              'UPDATE im_channel_bindings SET friday_channel_id = ?, updated_at = ? WHERE id = ?',
            ).run(newId, nowIso, binding.id);
          }
        }
      }

      // Migrate P2P target channel reference if IM bridge settings table exists.
      if (hasTable(db, 'im_bridge_settings')) {
        db.prepare(
          'UPDATE im_bridge_settings SET p2p_target_channel_id = ?, updated_at = ? WHERE p2p_target_channel_id = ?',
        ).run(newId, nowIso, oldId);
      }

      return true;
    });

    return runTx();
  };

  const updateChannelAvatar = (channelId: string, avatar: string | null): GroupChannelRecord | null => {
    const db = resolveDb();
    const id = normalizeChannelId(channelId);
    const existing = getChannelById(id);
    if (!existing) return null;
    if (hasChannelAvatarColumn(db)) {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE group_channels
        SET avatar = ?, updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
        WHERE id = ?
      `).run(avatar ?? null, now, now, id);
    }
    return getChannelById(id);
  };

  const listChannels = (): GroupChannelRecord[] => {
    ensureDefaultGroupChannel();
    const db = resolveDb();
    const localStatuses = loadLocalProjectStatusMap(db);
    const rows = db
      .prepare('SELECT * FROM group_channels')
      .all() as GroupChannelRow[];
    return rows.map((row) => mapChannelRowWithLiveStatus(db, row, localStatuses));
  };

  const touchChannel = (channelId: string, timestamp: string): void => {
    const db = resolveDb();
    const id = normalizeChannelId(channelId);
    if (id === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    db.prepare(`
      UPDATE group_channels
      SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
      WHERE id = ?
    `).run(timestamp, timestamp, id);
  };

  const getMessageById = (id: number): GroupMessageRecord | null => {
    const row = resolveDb()
      .prepare('SELECT * FROM group_messages WHERE id = ?')
      .get(id) as GroupMessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  };

  const getMessageByUid = (msgUid: string): GroupMessageRecord | null => {
    const row = resolveDb()
      .prepare('SELECT * FROM group_messages WHERE msg_uid = ?')
      .get(msgUid) as GroupMessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  };

  const insertMessage = (
    input: CreateGroupMessageDbInput,
  ): { message: GroupMessageRecord; deduplicated: boolean } => {
    const db = resolveDb();
    const msgUid = input.msgUid?.trim() || crypto.randomUUID();
    const existing = getMessageByUid(msgUid);
    if (existing) {
      return { message: existing, deduplicated: true };
    }

    const channelId = normalizeChannelId(input.channelId);
    if (channelId === MAIN_GROUP_CHANNEL_ID) {
      ensureDefaultGroupChannel();
    }
    const artifacts = normalizeStringArray(input.artifacts);
    const attachments = normalizeAttachmentsInput(input.attachments);
    const mentions = normalizeStringArray(input.mentions);
    const createdAt = input.createdAt?.trim() || nextLocalCreatedAtIso();
    const withAgentId = hasMessageAgentIdColumn(db);
    const withAvatarPokemonId = hasMessageAvatarPokemonIdColumn(db);
    const avatarPokemonId = normalizeStoredPokemonId(input.avatarPokemonId);
    const insertCols = [
      'msg_uid',
      'channel_id',
      'sender_type',
      'sender_name',
      'node_id',
      'node_name',
      'task_id',
      'task_title',
      ...(withAgentId ? ['agent_id'] : []),
      'session_id',
      'provider',
      ...(withAvatarPokemonId ? ['avatar_pokemon_id'] : []),
      'kind',
      'background',
      'conclusion',
      'content',
      'artifacts_json',
      'attachments_json',
      'mentions_json',
      'needs_user_attention',
      'created_at',
    ];
    const insertVals: unknown[] = [
      msgUid,
      channelId,
      input.senderType,
      input.senderName.trim() || 'Agent',
      input.nodeId?.trim() || 'local',
      input.nodeName?.trim() || '',
      input.taskId?.trim() || null,
      input.taskTitle?.trim() || null,
      ...(withAgentId ? [input.agentId?.trim() || null] : []),
      input.sessionId?.trim() || null,
      input.provider?.trim() || null,
      ...(withAvatarPokemonId ? [avatarPokemonId] : []),
      input.kind,
      input.background?.trim() || null,
      input.conclusion?.trim() || null,
      input.content ?? '',
      JSON.stringify(artifacts),
      JSON.stringify(attachments),
      JSON.stringify(mentions),
      input.needsUserAttention ? 1 : 0,
      createdAt,
    ];
    const placeholders = insertCols.map(() => '?').join(', ');
    const info = db
      .prepare(`INSERT INTO group_messages (${insertCols.join(', ')}) VALUES (${placeholders})`)
      .run(...insertVals);

    touchChannel(channelId, createdAt);

    const insertedId = Number(info.lastInsertRowid);
    const created = getMessageById(insertedId);
    if (!created) {
      throw new Error(`Failed to load inserted group message #${insertedId}`);
    }
    return { message: created, deduplicated: false };
  };

  const listMessages = (options: {
    channelId?: string | null;
    sinceId?: number;
    beforeId?: number;
    limit?: number;
  } = {}): { messages: GroupMessageRecord[]; hasMore: boolean } => {
    const db = resolveDb();
    const limit = clampLimit(options.limit);
    const scopedChannelId = options.channelId === null
      ? null
      : options.channelId !== undefined
        ? normalizeChannelId(options.channelId)
        : null;

    if (typeof options.sinceId === 'number' && Number.isFinite(options.sinceId)) {
      const since = Math.max(0, Math.floor(options.sinceId));
      const rows = scopedChannelId
        ? (db
            .prepare(
              'SELECT * FROM group_messages WHERE channel_id = ? AND id > ? ORDER BY created_at ASC, msg_uid ASC, id ASC LIMIT ?',
            )
            .all(scopedChannelId, since, limit + 1) as GroupMessageRow[])
        : (db
            .prepare(
              'SELECT * FROM group_messages WHERE id > ? ORDER BY created_at ASC, msg_uid ASC, id ASC LIMIT ?',
            )
            .all(since, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).map(mapMessageRow),
        hasMore,
      };
    }

    if (typeof options.beforeId === 'number' && Number.isFinite(options.beforeId)) {
      const before = Math.max(0, Math.floor(options.beforeId));
      const anchor = getMessageById(before);
      const rows = anchor
        ? scopedChannelId
          ? (db
              .prepare(
                `SELECT * FROM group_messages
                 WHERE channel_id = ?
                   AND (
                     created_at < ?
                     OR (created_at = ? AND msg_uid < ?)
                     OR (created_at = ? AND msg_uid = ? AND id < ?)
                   )
                 ORDER BY created_at DESC, msg_uid DESC, id DESC
                 LIMIT ?`,
              )
              .all(
                scopedChannelId,
                anchor.createdAt,
                anchor.createdAt,
                anchor.msgUid,
                anchor.createdAt,
                anchor.msgUid,
                anchor.id,
                limit + 1,
              ) as GroupMessageRow[])
          : (db
              .prepare(
                `SELECT * FROM group_messages
                 WHERE (
                   created_at < ?
                   OR (created_at = ? AND msg_uid < ?)
                   OR (created_at = ? AND msg_uid = ? AND id < ?)
                 )
                 ORDER BY created_at DESC, msg_uid DESC, id DESC
                 LIMIT ?`,
              )
              .all(
                anchor.createdAt,
                anchor.createdAt,
                anchor.msgUid,
                anchor.createdAt,
                anchor.msgUid,
                anchor.id,
                limit + 1,
              ) as GroupMessageRow[])
        : scopedChannelId
          ? (db
              .prepare(
                'SELECT * FROM group_messages WHERE channel_id = ? AND id < ? ORDER BY created_at DESC, msg_uid DESC, id DESC LIMIT ?',
              )
              .all(scopedChannelId, before, limit + 1) as GroupMessageRow[])
          : (db
              .prepare(
                'SELECT * FROM group_messages WHERE id < ? ORDER BY created_at DESC, msg_uid DESC, id DESC LIMIT ?',
              )
              .all(before, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).reverse().map(mapMessageRow),
        hasMore,
      };
    }

    const rows = scopedChannelId
      ? (db
          .prepare(
            'SELECT * FROM group_messages WHERE channel_id = ? ORDER BY created_at DESC, msg_uid DESC, id DESC LIMIT ?',
          )
          .all(scopedChannelId, limit + 1) as GroupMessageRow[])
      : (db
          .prepare('SELECT * FROM group_messages ORDER BY created_at DESC, msg_uid DESC, id DESC LIMIT ?')
          .all(limit + 1) as GroupMessageRow[]);
    const hasMore = rows.length > limit;
    return {
      messages: rows.slice(0, limit).reverse().map(mapMessageRow),
      hasMore,
    };
  };

  const listLocalMessagesSince = (
    sinceId: number,
    options: { localNodeId?: string; limit?: number } = {},
  ): { messages: GroupMessageRecord[]; hasMore: boolean } => {
    const db = resolveDb();
    const since = Math.max(0, Math.floor(sinceId));
    const localNodeId = options.localNodeId?.trim() || 'local';
    const limit = clampLimit(options.limit, 200, 500);
    const rows = db
      .prepare('SELECT * FROM group_messages WHERE id > ? AND node_id = ? ORDER BY id ASC LIMIT ?')
      .all(since, localNodeId, limit + 1) as GroupMessageRow[];
    const hasMore = rows.length > limit;
    return {
      messages: rows.slice(0, limit).map(mapMessageRow),
      hasMore,
    };
  };

  const getLatestMessageIdAtOrBefore = (channelId: string, createdAt: string): number => {
    const cleanCreatedAt = createdAt.trim();
    if (!cleanCreatedAt) return 0;
    const row = resolveDb()
      .prepare(
        `SELECT id FROM group_messages
         WHERE channel_id = ? AND created_at <= ?
         ORDER BY created_at DESC, msg_uid DESC, id DESC
         LIMIT 1`,
      )
      .get(normalizeChannelId(channelId), cleanCreatedAt) as { id: number } | undefined;
    return Number(row?.id ?? 0);
  };

  const getLatestMessageId = (channelId?: string | null): number => {
    if (channelId) {
      const row = resolveDb()
        .prepare('SELECT COALESCE(MAX(id), 0) AS latest_id FROM group_messages WHERE channel_id = ?')
        .get(normalizeChannelId(channelId)) as { latest_id: number } | undefined;
      return Number(row?.latest_id ?? 0);
    }
    const row = resolveDb()
      .prepare('SELECT COALESCE(MAX(id), 0) AS latest_id FROM group_messages')
      .get() as { latest_id: number } | undefined;
    return Number(row?.latest_id ?? 0);
  };

  const countChannelMessages = (options: {
    channelId: string;
    afterId?: number;
    beforeId?: number;
    excludeSenderTypes?: GroupMessageSenderType[];
  }): number => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const clauses: string[] = ['channel_id = ?'];
    const params: unknown[] = [channelId];

    if (typeof options.afterId === 'number' && Number.isFinite(options.afterId)) {
      clauses.push('id > ?');
      params.push(Math.max(0, Math.floor(options.afterId)));
    }
    if (typeof options.beforeId === 'number' && Number.isFinite(options.beforeId)) {
      const before = Math.max(0, Math.floor(options.beforeId));
      const anchor = options.afterId === undefined ? getMessageById(before) : null;
      if (anchor) {
        clauses.push(
          '(created_at < ? OR (created_at = ? AND msg_uid < ?) OR (created_at = ? AND msg_uid = ? AND id < ?))',
        );
        params.push(
          anchor.createdAt,
          anchor.createdAt,
          anchor.msgUid,
          anchor.createdAt,
          anchor.msgUid,
          anchor.id,
        );
      } else {
        clauses.push('id < ?');
        params.push(before);
      }
    }
    const excluded = options.excludeSenderTypes ?? [];
    if (excluded.length > 0) {
      const placeholders = excluded.map(() => '?').join(', ');
      clauses.push(`sender_type NOT IN (${placeholders})`);
      params.push(...excluded);
    }

    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM group_messages WHERE ${clauses.join(' AND ')}`)
      .get(...params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  };

  const getCursor = (readerId: string, channelId?: string | null): GroupCursorRecord => {
    const normalizedReader = readerId.trim();
    const normalizedChannel = channelId ? normalizeChannelId(channelId) : undefined;
    const key = resolveChannelCursorKey(normalizedReader, normalizedChannel);
    const row = resolveDb()
      .prepare('SELECT reader_id, last_message_id, updated_at FROM group_cursors WHERE reader_id = ?')
      .get(key) as GroupCursorRow | undefined;
    if (!row) {
      return {
        readerId: normalizedReader,
        ...(normalizedChannel ? { channelId: normalizedChannel } : {}),
        lastMessageId: 0,
        updatedAt: '',
      };
    }
    return {
      readerId: normalizedReader,
      ...(normalizedChannel ? { channelId: normalizedChannel } : {}),
      lastMessageId: Number(row.last_message_id),
      updatedAt: row.updated_at,
    };
  };

  const setCursor = (
    readerId: string,
    lastMessageId: number,
    channelId?: string | null,
  ): GroupCursorRecord => {
    const db = resolveDb();
    const normalizedReader = readerId.trim();
    const normalizedChannel = channelId ? normalizeChannelId(channelId) : undefined;
    const key = resolveChannelCursorKey(normalizedReader, normalizedChannel);
    const clampedId = Math.max(0, Math.floor(lastMessageId));
    const updatedAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO group_cursors (reader_id, last_message_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(reader_id) DO UPDATE SET
        last_message_id = MAX(group_cursors.last_message_id, excluded.last_message_id),
        updated_at = excluded.updated_at
    `).run(key, clampedId, updatedAt);

    return getCursor(normalizedReader, normalizedChannel);
  };

  const countUnread = (
    readerId: string,
    options: {
      channelId?: string | null;
      excludeSenderTypes?: GroupMessageSenderType[];
    } = {},
  ): number => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const cursor = getCursor(readerId, channelId);
    const excluded = options.excludeSenderTypes ?? [];

    if (excluded.length === 0) {
      const row = db
        .prepare('SELECT COUNT(*) AS count FROM group_messages WHERE channel_id = ? AND id > ?')
        .get(channelId, cursor.lastMessageId) as { count: number };
      return Number(row?.count ?? 0);
    }

    const placeholders = excluded.map(() => '?').join(', ');
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM group_messages WHERE channel_id = ? AND id > ? AND sender_type NOT IN (${placeholders})`,
      )
      .get(channelId, cursor.lastMessageId, ...excluded) as { count: number };
    return Number(row?.count ?? 0);
  };

  const countTotalUnread = (
    readerId: string,
    options: { excludeSenderTypes?: GroupMessageSenderType[] } = {},
  ): number => {
    ensureDefaultGroupChannel();
    const db = resolveDb();
    const normalizedReader = readerId.trim();
    const excluded = options.excludeSenderTypes ?? [];

    const hasTasksTable = hasTable(db, 'workbench_tasks');
    const hasProjectRefCols = hasChannelProjectRefColumns(db);
    const hasProjectStatusCol = getChannelColumnNames(db).has('project_status');

    const tasksJoinClause = hasTasksTable
      ? hasProjectRefCols
        ? `LEFT JOIN workbench_tasks wt
             ON wt.node_id = 'local'
            AND (
              (
                c.project_id IS NOT NULL
                AND TRIM(c.project_id) <> ''
                AND (c.project_node_id IS NULL OR TRIM(c.project_node_id) = '' OR c.project_node_id = 'local')
                AND wt.id = c.project_id
              )
              OR c.id = 'project:local:' || wt.id
            )`
        : `LEFT JOIN workbench_tasks wt
             ON wt.node_id = 'local'
            AND c.id = 'project:local:' || wt.id`
      : '';

    const effectiveProjectStatusExpr = hasTasksTable && hasProjectStatusCol
      ? "COALESCE(NULLIF(TRIM(wt.status), ''), NULLIF(TRIM(c.project_status), ''), '')"
      : hasTasksTable
        ? "COALESCE(NULLIF(TRIM(wt.status), ''), '')"
        : hasProjectStatusCol
          ? "COALESCE(NULLIF(TRIM(c.project_status), ''), '')"
          : null;

    const whereClauses: string[] = ['m.id > COALESCE(gc.last_message_id, 0)'];
    const params: unknown[] = [MAIN_GROUP_CHANNEL_ID, normalizedReader, normalizedReader];
    if (effectiveProjectStatusExpr) {
      whereClauses.push(`LOWER(${effectiveProjectStatusExpr}) <> 'archived'`);
    }
    if (excluded.length > 0) {
      const placeholders = excluded.map(() => '?').join(', ');
      whereClauses.push(`m.sender_type NOT IN (${placeholders})`);
      params.push(...excluded);
    }

    const row = db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM group_messages m
        INNER JOIN group_channels c ON c.id = m.channel_id
        LEFT JOIN group_cursors gc
          ON gc.reader_id = CASE WHEN c.id = ? THEN ? ELSE ? || '@' || c.id END
        ${tasksJoinClause}
        WHERE ${whereClauses.join(' AND ')}
      `)
      .get(...params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  };

  const listUnreadForReader = (
    readerId: string,
    options: {
      channelId?: string | null;
      excludeSenderTypes?: GroupMessageSenderType[];
      excludeSenderTaskId?: string | null;
      limit?: number;
    } = {},
  ): GroupMessageRecord[] => {
    const db = resolveDb();
    const channelId = normalizeChannelId(options.channelId);
    const cursor = getCursor(readerId, channelId);
    const limit = clampLimit(options.limit, 50, 200);
    const excluded = options.excludeSenderTypes ?? [];
    const excludeTask = options.excludeSenderTaskId?.trim() || null;

    const clauses: string[] = ['channel_id = ?', 'id > ?'];
    const params: unknown[] = [channelId, cursor.lastMessageId];

    if (excluded.length > 0) {
      const placeholders = excluded.map(() => '?').join(', ');
      clauses.push(`sender_type NOT IN (${placeholders})`);
      params.push(...excluded);
    }
    if (excludeTask) {
      // Exclude messages emitted by the target task itself on this local machine.
      clauses.push("NOT (task_id = ? AND node_id = 'local' AND sender_type IN ('owner', 'member'))");
      params.push(excludeTask);
    }

    const rows = db
      .prepare(`SELECT * FROM group_messages WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?`)
      .all(...params, limit) as GroupMessageRow[];
    return rows.map(mapMessageRow);
  };

  const buildChannelSummary = (
    channel: GroupChannelRecord,
    userReaderId: string,
  ): GroupChannelSummary => {
    const latestRow = resolveDb()
      .prepare('SELECT * FROM group_messages WHERE channel_id = ? ORDER BY created_at DESC, msg_uid DESC, id DESC LIMIT 1')
      .get(channel.id) as GroupMessageRow | undefined;
    const latestMessage = latestRow ? mapMessageRow(latestRow) : null;
    const unreadCount = countUnread(userReaderId, {
      channelId: channel.id,
      excludeSenderTypes: ['user'],
    });

    return {
      ...channel,
      lastMessageId: latestMessage?.id ?? null,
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
    userReaderId = 'user:local',
  ): GroupChannelSummary | null => {
    const channel = getChannelById(channelId);
    if (!channel) return null;
    return buildChannelSummary(channel, userReaderId);
  };

  const listChannelsWithSummaries = (userReaderId = 'user:local'): GroupChannelSummary[] => {
    ensureDefaultGroupChannel();
    const db = resolveDb();
    const normalizedReader = userReaderId.trim();
    const localStatuses = loadLocalProjectStatusMap(db);

    const withAgentId = hasMessageAgentIdColumn(db);
    type ChannelSummaryJoinedRow = GroupChannelRow & {
      latest_msg_id: number | null;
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

    const rows = db
      .prepare(`
        WITH latest_ranked AS (
          SELECT
            id,
            channel_id,
            ROW_NUMBER() OVER (
              PARTITION BY channel_id
              ORDER BY created_at DESC, msg_uid DESC, id DESC
            ) AS rn
          FROM group_messages
        ),
        latest_ids AS (
          SELECT channel_id, id AS max_id
          FROM latest_ranked
          WHERE rn = 1
        ),
        unread_counts AS (
          SELECT
            m.channel_id,
            COUNT(*) AS unread_count
          FROM group_messages m
          INNER JOIN group_channels c ON c.id = m.channel_id
          LEFT JOIN group_cursors gc
            ON gc.reader_id = CASE WHEN c.id = ? THEN ? ELSE ? || '@' || c.id END
          WHERE m.id > COALESCE(gc.last_message_id, 0)
            AND m.sender_type <> 'user'
          GROUP BY m.channel_id
        )
        SELECT
          c.*,
          lm.id AS latest_msg_id,
          lm.content AS latest_msg_content,
          lm.conclusion AS latest_msg_conclusion,
          lm.background AS latest_msg_background,
          lm.created_at AS latest_msg_created_at,
          lm.sender_name AS latest_msg_sender_name,
          lm.sender_type AS latest_msg_sender_type,
          lm.node_id AS latest_msg_node_id,
          ${withAgentId ? 'lm.agent_id' : 'NULL'} AS latest_msg_agent_id,
          lm.session_id AS latest_msg_session_id,
          lm.task_id AS latest_msg_task_id,
          COALESCE(u.unread_count, 0) AS unread_count
        FROM group_channels c
        LEFT JOIN latest_ids li ON li.channel_id = c.id
        LEFT JOIN group_messages lm ON lm.id = li.max_id
        LEFT JOIN unread_counts u ON u.channel_id = c.id
      `)
      .all(MAIN_GROUP_CHANNEL_ID, normalizedReader, normalizedReader) as ChannelSummaryJoinedRow[];

    const summaries: GroupChannelSummary[] = rows.map((row) => {
      const channel = mapChannelRowWithLiveStatus(db, row, localStatuses);
      return {
        ...channel,
        lastMessageId: row.latest_msg_id ?? null,
        lastMessagePreview: row.latest_msg_id !== null
          ? buildMessagePreviewFromFields(
              row.latest_msg_content,
              row.latest_msg_conclusion,
              row.latest_msg_background,
            )
          : null,
        lastMessageAt: row.latest_msg_created_at ?? null,
        lastSenderName: row.latest_msg_sender_name ?? null,
        ...(row.latest_msg_id !== null && row.latest_msg_sender_type
          ? {
              lastSenderType: row.latest_msg_sender_type,
              lastSenderNodeId: row.latest_msg_node_id ?? 'local',
              lastSenderAgentId: row.latest_msg_agent_id?.trim() || null,
              lastSenderSessionId: row.latest_msg_session_id?.trim() || null,
              lastSenderTaskId: row.latest_msg_task_id?.trim() || null,
            }
          : {}),
        unreadCount: Number(row.unread_count ?? 0),
      };
    });

    return summaries.sort((a, b) => {
      if (a.id === MAIN_GROUP_CHANNEL_ID) return -1;
      if (b.id === MAIN_GROUP_CHANNEL_ID) return 1;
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
            WHERE task_id IS NOT NULL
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
            WHERE task_id IS NOT NULL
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
    const withAgentId = hasMessageAgentIdColumn(db);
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
          ${withAgentId ? 'm.agent_id' : 'NULL AS agent_id'},
          m.session_id
        FROM group_messages m
        INNER JOIN (
          SELECT MAX(id) AS max_id
          FROM group_messages
          WHERE channel_id IN (${placeholders})
            AND sender_type IN ('owner', 'member')
          GROUP BY
            channel_id,
            node_id,
            COALESCE(
              NULLIF(TRIM(${withAgentId ? 'agent_id' : 'NULL'}), ''),
              NULLIF(TRIM(session_id), ''),
              NULLIF(TRIM(task_id), ''),
              sender_name
            )
        ) latest ON latest.max_id = m.id
        ORDER BY m.id DESC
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

  const REMOTE_AVATAR_CACHE_CONFIG_KEY = 'remote_agent_avatars_v1';

  type PersistedRemoteAvatarSnapshotRecord = {
    id: string;
    name?: string | null;
    role?: string | null;
    sessionId?: string | null;
    avatarPokemonId?: number | null;
  };

  /**
   * Loads offline-resilient remote agent avatar snapshots from SQLite:
   * 1) `app_config['remote_agent_avatars_v1']` (primary persisted cache written whenever remote avatars are observed),
   * 2) `group_channels.participants_json` (for remote participants carrying persisted `avatarPokemonId`),
   * 3) `group_messages` (`node_id <> 'local' AND avatar_pokemon_id IS NOT NULL`).
   */
  const loadPersistedRemoteAvatarSnapshots = (): Record<string, PersistedRemoteAvatarSnapshotRecord[]> => {
    const db = resolveDb();
    const byNode = new Map<string, Map<string, PersistedRemoteAvatarSnapshotRecord>>();

    const mergeRecord = (
      rawNodeId: string | null | undefined,
      record: PersistedRemoteAvatarSnapshotRecord,
      preferIncoming = false,
    ) => {
      const nodeId = rawNodeId?.trim() || '';
      const id = record.id?.trim() || '';
      if (!nodeId || nodeId === 'local' || !id) return;
      let nodeMap = byNode.get(nodeId);
      if (!nodeMap) {
        nodeMap = new Map();
        byNode.set(nodeId, nodeMap);
      }
      const prev = nodeMap.get(id);
      const nextAvatar = normalizeStoredPokemonId(record.avatarPokemonId);
      const prevAvatar = normalizeStoredPokemonId(prev?.avatarPokemonId);
      const nextName = record.name?.trim() || null;
      const nextRole = record.role?.trim() || null;
      const nextSession = record.sessionId?.trim() || null;
      nodeMap.set(id, {
        id,
        name: preferIncoming ? (nextName ?? prev?.name ?? null) : (prev?.name ?? nextName),
        role: preferIncoming ? (nextRole ?? prev?.role ?? null) : (prev?.role ?? nextRole),
        sessionId: preferIncoming ? (nextSession ?? prev?.sessionId ?? null) : (prev?.sessionId ?? nextSession),
        avatarPokemonId: preferIncoming ? (nextAvatar ?? prevAvatar) : (prevAvatar ?? nextAvatar),
      });
    };

    // 1. Primary persisted snapshot in `app_config`.
    if (hasTable(db, 'app_config')) {
      try {
        const row = db
          .prepare('SELECT value FROM app_config WHERE key = ?')
          .get(REMOTE_AVATAR_CACHE_CONFIG_KEY) as { value?: string } | undefined;
        if (row?.value) {
          const parsed = JSON.parse(row.value) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [nodeId, list] of Object.entries(parsed as Record<string, unknown>)) {
              if (!Array.isArray(list)) continue;
              for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                const rec = item as Record<string, unknown>;
                const id = typeof rec.id === 'string' ? rec.id.trim() : '';
                if (!id) continue;
                mergeRecord(
                  nodeId,
                  {
                    id,
                    name: typeof rec.name === 'string' ? rec.name.trim() || null : null,
                    role: typeof rec.role === 'string' ? rec.role.trim() || null : null,
                    sessionId: typeof rec.sessionId === 'string' ? rec.sessionId.trim() || null : null,
                    avatarPokemonId: normalizeStoredPokemonId(rec.avatarPokemonId),
                  },
                  true,
                );
              }
            }
          }
        }
      } catch {
        // Ignore corrupt config JSON cleanly.
      }
    }

    // 2. Fallback from `group_channels.participants_json` (covers upgrades before first live refresh).
    if (hasTable(db, 'group_channels')) {
      try {
        const channelRows = db
          .prepare('SELECT participants_json FROM group_channels ORDER BY updated_at DESC')
          .all() as Array<{ participants_json: string }>;
        for (const ch of channelRows) {
          const participants = parseParticipantsJson(ch.participants_json);
          for (const p of participants) {
            if (p.kind === 'user' || !p.nodeId || p.nodeId === 'local') continue;
            const id = p.agentId?.trim() || p.taskId?.trim() || '';
            const avatarId = normalizeStoredPokemonId(p.avatarPokemonId);
            if (!id || avatarId === null) continue;
            const label = p.label?.trim() || '';
            mergeRecord(p.nodeId, {
              id,
              name: label && label !== id ? label : null,
              role: p.kind === 'owner' || p.taskId === '_friday' ? '总控' : null,
              sessionId: p.sessionId?.trim() || null,
              avatarPokemonId: avatarId,
            });
          }
        }
      } catch {
        // Non-fatal fallback scan.
      }
    }

    // 3. Fallback from `group_messages.avatar_pokemon_id` (most recent per remote sender).
    if (hasTable(db, 'group_messages') && hasMessageAvatarPokemonIdColumn(db)) {
      try {
        const withAgentId = hasMessageAgentIdColumn(db);
        const msgRows = db
          .prepare(`
            SELECT
              node_id,
              ${withAgentId ? 'agent_id' : 'NULL AS agent_id'},
              task_id,
              session_id,
              sender_type,
              sender_name,
              avatar_pokemon_id
            FROM group_messages
            WHERE node_id <> 'local'
              AND sender_type IN ('owner', 'member')
              AND avatar_pokemon_id IS NOT NULL
            ORDER BY created_at DESC, id DESC
          `)
          .all() as Array<{
          node_id: string;
          agent_id: string | null;
          task_id: string | null;
          session_id: string | null;
          sender_type: GroupMessageSenderType;
          sender_name: string;
          avatar_pokemon_id: number | null;
        }>;
        for (const row of msgRows) {
          const id = row.agent_id?.trim() || (row.sender_type === 'owner' ? '_friday' : row.task_id?.trim()) || '';
          const avatarId = normalizeStoredPokemonId(row.avatar_pokemon_id);
          if (!id || avatarId === null) continue;
          const name = row.sender_name?.trim() || '';
          mergeRecord(row.node_id, {
            id,
            name: name && name !== id ? name : null,
            role: row.sender_type === 'owner' || row.task_id === '_friday' ? '总控' : null,
            sessionId: row.session_id?.trim() || null,
            avatarPokemonId: avatarId,
          });
        }
      } catch {
        // Non-fatal fallback scan.
      }
    }

    const result: Record<string, PersistedRemoteAvatarSnapshotRecord[]> = {};
    for (const [nodeId, map] of byNode.entries()) {
      result[nodeId] = Array.from(map.values());
    }
    return result;
  };

  /** Persists the current remote agent avatar snapshot map into SQLite `app_config`. */
  const savePersistedRemoteAvatarSnapshots = (
    snapshots: Record<string, ReadonlyArray<PersistedRemoteAvatarSnapshotRecord>>,
  ): void => {
    const db = resolveDb();
    if (!hasTable(db, 'app_config')) return;
    try {
      const sanitized: Record<string, PersistedRemoteAvatarSnapshotRecord[]> = {};
      for (const [rawNodeId, list] of Object.entries(snapshots)) {
        const nodeId = rawNodeId.trim();
        if (!nodeId || nodeId === 'local' || !Array.isArray(list) || list.length === 0) continue;
        const cleanList: PersistedRemoteAvatarSnapshotRecord[] = [];
        for (const item of list) {
          const id = item.id?.trim();
          if (!id) continue;
          cleanList.push({
            id,
            name: item.name?.trim() || null,
            role: item.role?.trim() || null,
            sessionId: item.sessionId?.trim() || null,
            avatarPokemonId: normalizeStoredPokemonId(item.avatarPokemonId),
          });
        }
        if (cleanList.length > 0) {
          sanitized[nodeId] = cleanList;
        }
      }
      db.prepare(
        `INSERT INTO app_config (key, value, updated_at)
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = CURRENT_TIMESTAMP`,
      ).run(REMOTE_AVATAR_CACHE_CONFIG_KEY, JSON.stringify(sanitized));
    } catch {
      // Best-effort offline cache persistence must never interrupt chat flow.
    }
  };

  return {
    ensureDefaultGroupChannel,
    getChannelById,
    findProjectChannel,
    upsertChannel,
    renameChannelId,
    updateChannelAvatar,
    listChannels,
    touchChannel,
    getChannelSummary,
    listChannelsWithSummaries,
    insertMessage,
    getMessageById,
    getMessageByUid,
    listMessages,
    listLocalMessagesSince,
    getLatestMessageId,
    getLatestMessageIdAtOrBefore,
    countChannelMessages,
    getCursor,
    setCursor,
    countUnread,
    countTotalUnread,
    listUnreadForReader,
    listMemberActivityStats,
    listChannelHistoricalSenders,
    listHistoricalSendersByChannelIds,
    loadPersistedRemoteAvatarSnapshots,
    savePersistedRemoteAvatarSnapshots,
  };
}

/** Shared SQLite repository for group chat channels, messages, and read cursors, consumed by server/modules/group-chat. */
export const groupChatDb = createGroupChatRepository();

export type GroupChatRepository = ReturnType<typeof createGroupChatRepository>;
