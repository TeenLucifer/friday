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

function mapMessageRow(row: GroupMessageRow): GroupMessageRecord {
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

  const hasMessageAgentIdColumn = (db: Database): boolean => {
    const cached = messageColumnsCache.get(db);
    if (cached) return cached.has('agent_id');
    const cols = db.prepare('PRAGMA table_info(group_messages)').all() as Array<{ name: string }>;
    const set = new Set(cols.map((col) => col.name));
    if (set.has('agent_id')) {
      messageColumnsCache.set(db, set);
    }
    return set.has('agent_id');
  };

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
    const createdAt = input.createdAt?.trim() || new Date().toISOString();
    const withAgentId = hasMessageAgentIdColumn(db);
    const info = withAgentId
      ? db
          .prepare(`
            INSERT INTO group_messages (
              msg_uid,
              channel_id,
              sender_type,
              sender_name,
              node_id,
              node_name,
              task_id,
              task_title,
              agent_id,
              session_id,
              provider,
              kind,
              background,
              conclusion,
              content,
              artifacts_json,
              attachments_json,
              mentions_json,
              needs_user_attention,
              created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            msgUid,
            channelId,
            input.senderType,
            input.senderName.trim() || 'Agent',
            input.nodeId?.trim() || 'local',
            input.nodeName?.trim() || '',
            input.taskId?.trim() || null,
            input.taskTitle?.trim() || null,
            input.agentId?.trim() || null,
            input.sessionId?.trim() || null,
            input.provider?.trim() || null,
            input.kind,
            input.background?.trim() || null,
            input.conclusion?.trim() || null,
            input.content ?? '',
            JSON.stringify(artifacts),
            JSON.stringify(attachments),
            JSON.stringify(mentions),
            input.needsUserAttention ? 1 : 0,
            createdAt,
          )
      : db
          .prepare(`
            INSERT INTO group_messages (
              msg_uid,
              channel_id,
              sender_type,
              sender_name,
              node_id,
              node_name,
              task_id,
              task_title,
              session_id,
              provider,
              kind,
              background,
              conclusion,
              content,
              artifacts_json,
              attachments_json,
              mentions_json,
              needs_user_attention,
              created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            msgUid,
            channelId,
            input.senderType,
            input.senderName.trim() || 'Agent',
            input.nodeId?.trim() || 'local',
            input.nodeName?.trim() || '',
            input.taskId?.trim() || null,
            input.taskTitle?.trim() || null,
            input.sessionId?.trim() || null,
            input.provider?.trim() || null,
            input.kind,
            input.background?.trim() || null,
            input.conclusion?.trim() || null,
            input.content ?? '',
            JSON.stringify(artifacts),
            JSON.stringify(attachments),
            JSON.stringify(mentions),
            input.needsUserAttention ? 1 : 0,
            createdAt,
          );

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
            .prepare('SELECT * FROM group_messages WHERE channel_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
            .all(scopedChannelId, since, limit + 1) as GroupMessageRow[])
        : (db
            .prepare('SELECT * FROM group_messages WHERE id > ? ORDER BY id ASC LIMIT ?')
            .all(since, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).map(mapMessageRow),
        hasMore,
      };
    }

    if (typeof options.beforeId === 'number' && Number.isFinite(options.beforeId)) {
      const before = Math.max(0, Math.floor(options.beforeId));
      const rows = scopedChannelId
        ? (db
            .prepare('SELECT * FROM group_messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
            .all(scopedChannelId, before, limit + 1) as GroupMessageRow[])
        : (db
            .prepare('SELECT * FROM group_messages WHERE id < ? ORDER BY id DESC LIMIT ?')
            .all(before, limit + 1) as GroupMessageRow[]);
      const hasMore = rows.length > limit;
      return {
        messages: rows.slice(0, limit).reverse().map(mapMessageRow),
        hasMore,
      };
    }

    const rows = scopedChannelId
      ? (db
          .prepare('SELECT * FROM group_messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?')
          .all(scopedChannelId, limit + 1) as GroupMessageRow[])
      : (db
          .prepare('SELECT * FROM group_messages ORDER BY id DESC LIMIT ?')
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
      clauses.push('id < ?');
      params.push(Math.max(0, Math.floor(options.beforeId)));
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
      .prepare('SELECT * FROM group_messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1')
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
        WITH latest_ids AS (
          SELECT channel_id, MAX(id) AS max_id
          FROM group_messages
          GROUP BY channel_id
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

/** Shared SQLite repository for group chat channels, messages, and read cursors, consumed by server/modules/group-chat. */
export const groupChatDb = createGroupChatRepository();

export type GroupChatRepository = ReturnType<typeof createGroupChatRepository>;
