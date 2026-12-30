import fs from 'node:fs';

import type { Database } from 'better-sqlite3';

import { calcAgentProgression } from '@shared/pokemonEvolution.js';
import {
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
  GLOBAL_AGENT_TEMPLATE_ID,
} from '@/modules/database/repositories/agents.db.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  LAST_SCANNED_AT_SQL,
  PROJECTS_TABLE_SCHEMA_SQL,
  SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL,
  SESSIONS_TABLE_SCHEMA_SQL,
  SESSION_PINS_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  USER_PREFERENCES_TABLE_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/schema.js';
import { escapeSqlLikePattern, tableExists } from '@/modules/database/sqlite-helpers.js';

const SQLITE_UUID_SQL = `
lower(hex(randomblob(4))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(6)))
`;

type TableInfoRow = {
  name: string;
  pk: number;
};

const addColumnToTableIfNotExists = (
  db: Database,
  tableName: string,
  columnNames: string[],
  columnName: string,
  columnType: string
) => {
  if (!columnNames.includes(columnName)) {
    console.log(`Running migration: Adding ${columnName} column to ${tableName} table`);
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`);
  }
};

const getTableInfo = (db: Database, tableName: string): TableInfoRow[] =>
  db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];

const tableHasRows = (db: Database, tableName: string): boolean => {
  if (!tableExists(db, tableName)) return false;
  const row = db.prepare(`SELECT 1 AS found FROM ${tableName} LIMIT 1`).get() as { found: number } | undefined;
  return Boolean(row);
};

type MigrationBackupGuard = {
  ensureBackupBeforeDestructiveMigration: (tableName: string) => void;
};

const createMigrationBackupGuard = (db: Database): MigrationBackupGuard => {
  let backedUp = false;
  return {
    ensureBackupBeforeDestructiveMigration(tableName: string): void {
      if (backedUp) return;
      const dbPath = db.name;
      if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) {
        return;
      }
      if (!tableHasRows(db, tableName)) {
        return;
      }
      try {
        try {
          db.pragma('wal_checkpoint(TRUNCATE)');
        } catch {
          // Non-WAL databases or locked checkpoints can still copy the main file.
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = `${dbPath}.pre-migration-${stamp}.bak`;
        fs.copyFileSync(dbPath, backupPath);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(backupPath, 0o600);
          } catch {
            // Best-effort permission tightening.
          }
        }
        backedUp = true;
        console.log(`Created pre-migration database backup: ${backupPath}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to create pre-migration database backup before modifying ${tableName}: ${message}`);
      }
    },
  };
};

const migrateLegacySessionNames = (db: Database, backupGuard: MigrationBackupGuard): void => {
  const hasLegacySessionNamesTable = tableExists(db, 'session_names');
  const hasSessionsTable = tableExists(db, 'sessions');

  if (!hasLegacySessionNamesTable) {
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('session_names');

  const runTx = db.transaction(() => {
    if (hasSessionsTable) {
      console.log('Running migration: Merging session_names into sessions');
      db.exec(`
        INSERT INTO sessions (session_id, provider, custom_name, created_at, updated_at)
        SELECT
          session_id,
          COALESCE(provider, 'claude'),
          custom_name,
          COALESCE(created_at, CURRENT_TIMESTAMP),
          COALESCE(updated_at, CURRENT_TIMESTAMP)
        FROM session_names
        WHERE true
        ON CONFLICT(session_id) DO UPDATE SET
          provider = excluded.provider,
          custom_name = COALESCE(excluded.custom_name, sessions.custom_name),
          created_at = COALESCE(sessions.created_at, excluded.created_at),
          updated_at = COALESCE(excluded.updated_at, sessions.updated_at)
      `);
      db.exec('DROP TABLE session_names');
      return;
    }

    console.log('Running migration: Renaming session_names table to sessions');
    db.exec('ALTER TABLE session_names RENAME TO sessions');
  });
  runTx();
};

const migrateLegacyWorkspaceTableIntoProjects = (db: Database): void => {
  db.exec(PROJECTS_TABLE_SCHEMA_SQL);

  if (!tableExists(db, 'workspace_original_paths')) {
    return;
  }

  console.log('Running migration: Migrating workspace_original_paths data into projects');
  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      CASE
        WHEN workspace_id IS NULL OR trim(workspace_id) = ''
        THEN ${SQLITE_UUID_SQL}
        ELSE workspace_id
      END,
      workspace_path,
      custom_workspace_name,
      COALESCE(isStarred, 0),
      0
    FROM workspace_original_paths
    WHERE workspace_path IS NOT NULL AND trim(workspace_path) <> ''
    ON CONFLICT(project_path) DO UPDATE SET
      custom_project_name = COALESCE(projects.custom_project_name, excluded.custom_project_name),
      isStarred = COALESCE(projects.isStarred, excluded.isStarred)
  `);
};

const rebuildProjectsTableWithPrimaryKeySchema = (db: Database, backupGuard: MigrationBackupGuard): void => {
  const hasProjectsTable = tableExists(db, 'projects');
  if (!hasProjectsTable) {
    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    return;
  }

  const projectsTableInfo = getTableInfo(db, 'projects');
  const columnNames = projectsTableInfo.map((column) => column.name);
  const hasProjectIdPrimaryKey = projectsTableInfo.some(
    (column) => column.name === 'project_id' && column.pk === 1,
  );

  if (hasProjectIdPrimaryKey) {
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'custom_project_name', 'TEXT DEFAULT NULL');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isStarred', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    db.exec(`
      UPDATE projects
      SET project_id = ${SQLITE_UUID_SQL}
      WHERE project_id IS NULL OR trim(project_id) = ''
    `);
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('projects');
  console.log('Running migration: Rebuilding projects table to enforce project_id primary key');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const customProjectNameExpression = columnNames.includes('custom_project_name')
    ? 'custom_project_name'
    : columnNames.includes('custom_workspace_name')
      ? 'custom_workspace_name'
      : 'NULL';

  const isStarredExpression = columnNames.includes('isStarred') ? 'COALESCE(isStarred, 0)' : '0';

  const isArchivedExpression = columnNames.includes('isArchived') ? 'COALESCE(isArchived, 0)' : '0';

  const projectIdExpression = columnNames.includes('project_id')
    ? `CASE
         WHEN project_id IS NULL OR trim(project_id) = ''
         THEN ${SQLITE_UUID_SQL}
         ELSE project_id
       END`
    : SQLITE_UUID_SQL;

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS projects__new');
    db.exec(`
      CREATE TABLE projects__new (
        project_id TEXT PRIMARY KEY NOT NULL,
        project_path TEXT NOT NULL UNIQUE,
        custom_project_name TEXT DEFAULT NULL,
        isStarred BOOLEAN DEFAULT 0,
        isArchived BOOLEAN DEFAULT 0
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          ${projectPathExpression} AS project_path,
          ${customProjectNameExpression} AS custom_project_name,
          ${isStarredExpression} AS isStarred,
          ${isArchivedExpression} AS isArchived,
          ${projectIdExpression} AS candidate_project_id,
          rowid AS source_rowid
        FROM projects
        WHERE ${projectPathExpression} IS NOT NULL AND trim(${projectPathExpression}) <> ''
      ),
      deduped_paths AS (
        SELECT
          project_path,
          custom_project_name,
          isStarred,
          isArchived,
          candidate_project_id,
          source_rowid,
          ROW_NUMBER() OVER (PARTITION BY project_path ORDER BY source_rowid) AS project_path_rank
        FROM source_rows
      ),
      prepared_rows AS (
        SELECT
          CASE
            WHEN ROW_NUMBER() OVER (PARTITION BY candidate_project_id ORDER BY source_rowid) = 1
            THEN candidate_project_id
            ELSE ${SQLITE_UUID_SQL}
          END AS project_id,
          project_path,
          custom_project_name,
          isStarred,
          isArchived
        FROM deduped_paths
        WHERE project_path_rank = 1
      )
      INSERT INTO projects__new (
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      )
      SELECT
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      FROM prepared_rows
    `);
    db.exec('DROP TABLE projects');
    db.exec('ALTER TABLE projects__new RENAME TO projects');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

const rebuildSessionsTableWithProjectSchema = (db: Database, backupGuard: MigrationBackupGuard): void => {
  const hasSessions = tableExists(db, 'sessions');
  if (!hasSessions) {
    db.exec(SESSIONS_TABLE_SCHEMA_SQL);
    return;
  }

  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);
  const primaryKeyColumns = sessionsTableInfo
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);

  const shouldRebuild =
    !columnNames.includes('project_path') ||
    primaryKeyColumns.length !== 1 ||
    primaryKeyColumns[0] !== 'session_id' ||
    !columnNames.includes('provider');

  if (!shouldRebuild) {
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'jsonl_path', 'TEXT');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'created_at', 'DATETIME');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'updated_at', 'DATETIME');
    db.exec('UPDATE sessions SET isArchived = COALESCE(isArchived, 0)');
    db.exec('UPDATE sessions SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP)');
    db.exec('UPDATE sessions SET updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)');
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('sessions');
  console.log('Running migration: Rebuilding sessions table to project-based schema');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const providerExpression = columnNames.includes('provider')
    ? "COALESCE(provider, 'claude')"
    : "'claude'";

  const customNameExpression = columnNames.includes('custom_name')
    ? 'custom_name'
    : 'NULL';

  const jsonlPathExpression = columnNames.includes('jsonl_path')
    ? 'jsonl_path'
    : 'NULL';

  const isArchivedExpression = columnNames.includes('isArchived')
    ? 'COALESCE(isArchived, 0)'
    : '0';

  const createdAtExpression = columnNames.includes('created_at')
    ? 'COALESCE(created_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  const updatedAtExpression = columnNames.includes('updated_at')
    ? 'COALESCE(updated_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS sessions__new');
    db.exec(`
      CREATE TABLE sessions__new (
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
        custom_name TEXT,
        project_path TEXT,
        jsonl_path TEXT,
        isArchived BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id),
        FOREIGN KEY (project_path) REFERENCES projects(project_path)
        ON DELETE SET NULL
        ON UPDATE CASCADE
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          session_id,
          ${providerExpression} AS provider,
          ${customNameExpression} AS custom_name,
          ${projectPathExpression} AS project_path,
          ${jsonlPathExpression} AS jsonl_path,
          ${isArchivedExpression} AS isArchived,
          ${createdAtExpression} AS created_at,
          ${updatedAtExpression} AS updated_at,
          rowid AS source_rowid
        FROM sessions
        WHERE session_id IS NOT NULL AND trim(session_id) <> ''
      ),
      ranked_rows AS (
        SELECT
          session_id,
          provider,
          custom_name,
          project_path,
          jsonl_path,
          isArchived,
          created_at,
          updated_at,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, source_rowid DESC
          ) AS session_rank
        FROM source_rows
      )
      INSERT INTO sessions__new (
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      )
      SELECT
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      FROM ranked_rows
      WHERE session_rank = 1
    `);
    db.exec('DROP TABLE sessions');
    db.exec('ALTER TABLE sessions__new RENAME TO sessions');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/**
 * Adds the `provider_session_id` mapping column used by the session gateway.
 *
 * Rows that existed before this migration were always keyed directly by the
 * provider-native session id, so backfilling `provider_session_id` with
 * `session_id` keeps every legacy row resolvable through the new mapping.
 */
const addProviderSessionIdMapping = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'provider_session_id', 'TEXT');
  db.exec(`
    UPDATE sessions
    SET provider_session_id = session_id
    WHERE provider_session_id IS NULL
  `);
};

/**
 * Adds the `forked_from_session_id` column recording where a branched session
 * came from.
 *
 * Nothing is backfilled: a session that predates forking was not forked.
 */
/**
 * Adds the transcript path to the superseded-session record.
 *
 * Only rows written before this column existed lack it, and there is nothing
 * to backfill from — the session stopped pointing at that file when the row
 * was created — so they keep a NULL and the delete path skips them.
 */
const addSupersededTranscriptPathColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'jsonl_path', 'TEXT');
};

/**
 * Adds the reason a session left a provider session behind.
 *
 * Every row written before clearing context existed came from an edit, which
 * is what the column defaults to.
 */
const addSupersededReasonColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'reason', "TEXT NOT NULL DEFAULT 'edit'");
};

const addForkedFromSessionIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'forked_from_session_id', 'TEXT');
};

/**
 * Adds the `model` column that records which model each session runs with.
 *
 * Left NULL for pre-existing rows on purpose: the model resolver falls back to
 * the provider-native lookup for sessions the app has never sent on, so a
 * backfilled guess would only mask the real value.
 */
const addSessionModelColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'model', 'TEXT');
};

/**
 * Adds the `effort` column that records a session's reasoning-effort choice.
 *
 * Existing rows stay NULL so clients can continue falling back to their
 * per-provider preference until the user selects an effort or sends a turn.
 */
const addSessionEffortColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'effort', 'TEXT');
};

const ensureProjectsForSessionPaths = (db: Database): void => {
  if (!tableExists(db, 'sessions')) {
    return;
  }

  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      ${SQLITE_UUID_SQL},
      project_path,
      NULL,
      0,
      0
    FROM sessions
    WHERE project_path IS NOT NULL AND trim(project_path) <> ''
    ON CONFLICT(project_path) DO NOTHING
  `);
};

const addGroupChannelsAvatarColumn = (db: Database): void => {
  if (!tableExists(db, 'group_channels')) return;
  const columnNames = getTableInfo(db, 'group_channels').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_channels', columnNames, 'avatar', 'TEXT');
};

const addGroupChannelsProjectRefColumns = (db: Database): void => {
  if (!tableExists(db, 'group_channels')) return;
  const columnNames = getTableInfo(db, 'group_channels').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_channels', columnNames, 'project_node_id', 'TEXT');
  addColumnToTableIfNotExists(db, 'group_channels', columnNames, 'project_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_group_channels_project_ref ON group_channels(project_node_id, project_id)');

  // Idempotently backfill project_node_id & project_id for legacy `project:<nodeId>:<taskId>` rows.
  const legacyRows = db
    .prepare(
      "SELECT id FROM group_channels WHERE (project_id IS NULL OR trim(project_id) = '') AND id LIKE 'project:%'",
    )
    .all() as Array<{ id: string }>;

  if (legacyRows.length === 0) return;
  const updateStmt = db.prepare(`
    UPDATE group_channels
    SET project_node_id = COALESCE(NULLIF(trim(project_node_id), ''), ?),
        project_id = ?
    WHERE id = ?
  `);

  for (const row of legacyRows) {
    const rest = row.id.slice('project:'.length);
    const sepIndex = rest.indexOf(':');
    if (sepIndex <= 0) continue;
    const nodeId = rest.slice(0, sepIndex).trim();
    const projectId = rest.slice(sepIndex + 1).trim();
    if (!nodeId || !projectId) continue;
    updateStmt.run(nodeId, projectId, row.id);
  }
};

const addGroupChannelsProjectStatusColumn = (db: Database): void => {
  if (!tableExists(db, 'group_channels')) return;
  const columnNames = getTableInfo(db, 'group_channels').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_channels', columnNames, 'project_status', 'TEXT');
};

const addGroupMessagesChannelIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'group_messages').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_messages', columnNames, 'channel_id', "TEXT NOT NULL DEFAULT 'group'");
  db.exec("UPDATE group_messages SET channel_id = 'group' WHERE channel_id IS NULL OR trim(channel_id) = ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_group_messages_channel_id ON group_messages(channel_id, id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_group_messages_channel_timeline ON group_messages(channel_id, created_at, msg_uid, id)');
};

const addGroupMessagesAttachmentsJsonColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'group_messages').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_messages', columnNames, 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");
};

/**
 * Idempotently adds `group_messages.agent_id` and backfills missing `agent_id` values
 * for historical agent messages by matching `(node_id, session_id)` against `workbench_agents`.
 */
const addGroupMessagesAgentIdColumn = (db: Database): void => {
  if (!tableExists(db, 'group_messages')) return;
  const columnNames = getTableInfo(db, 'group_messages').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_messages', columnNames, 'agent_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_group_messages_agent_id ON group_messages(node_id, agent_id, id DESC)');

  if (!tableExists(db, 'workbench_agents')) return;
  db.exec(`
    UPDATE group_messages
    SET agent_id = (
      SELECT wa.id
      FROM workbench_agents wa
      WHERE wa.node_id = group_messages.node_id
        AND wa.session_id IS NOT NULL
        AND LOWER(TRIM(wa.session_id)) = LOWER(TRIM(group_messages.session_id))
      ORDER BY CASE WHEN wa.status = 'active' THEN 0 ELSE 1 END ASC, wa.updated_at DESC
      LIMIT 1
    )
    WHERE (agent_id IS NULL OR TRIM(agent_id) = '')
      AND sender_type IN ('owner', 'member')
      AND session_id IS NOT NULL
      AND TRIM(session_id) <> ''
      AND EXISTS (
        SELECT 1
        FROM workbench_agents wa
        WHERE wa.node_id = group_messages.node_id
          AND wa.session_id IS NOT NULL
          AND LOWER(TRIM(wa.session_id)) = LOWER(TRIM(group_messages.session_id))
      )
  `);
};

/**
 * Idempotently adds `group_messages.avatar_pokemon_id` and backfills missing values for
 * historical local agent messages from `workbench_agents` so offline/archived avatars survive restarts.
 */
const addGroupMessagesAvatarPokemonIdColumn = (db: Database): void => {
  if (!tableExists(db, 'group_messages')) return;
  const columnNames = getTableInfo(db, 'group_messages').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'group_messages', columnNames, 'avatar_pokemon_id', 'INTEGER');

  if (!tableExists(db, 'workbench_agents')) return;
  db.exec(`
    UPDATE group_messages
    SET avatar_pokemon_id = (
      SELECT wa.avatar_pokemon_id
      FROM workbench_agents wa
      WHERE wa.node_id = group_messages.node_id
        AND wa.avatar_pokemon_id IS NOT NULL
        AND (
          (group_messages.agent_id IS NOT NULL AND TRIM(group_messages.agent_id) <> '' AND wa.id = group_messages.agent_id)
          OR (
            group_messages.session_id IS NOT NULL
            AND TRIM(group_messages.session_id) <> ''
            AND wa.session_id IS NOT NULL
            AND LOWER(TRIM(wa.session_id)) = LOWER(TRIM(group_messages.session_id))
          )
        )
      ORDER BY CASE WHEN wa.status = 'active' THEN 0 ELSE 1 END ASC, wa.updated_at DESC
      LIMIT 1
    )
    WHERE avatar_pokemon_id IS NULL
      AND sender_type IN ('owner', 'member')
      AND EXISTS (
        SELECT 1
        FROM workbench_agents wa
        WHERE wa.node_id = group_messages.node_id
          AND wa.avatar_pokemon_id IS NOT NULL
          AND (
            (group_messages.agent_id IS NOT NULL AND TRIM(group_messages.agent_id) <> '' AND wa.id = group_messages.agent_id)
            OR (
              group_messages.session_id IS NOT NULL
              AND TRIM(group_messages.session_id) <> ''
              AND wa.session_id IS NOT NULL
              AND LOWER(TRIM(wa.session_id)) = LOWER(TRIM(group_messages.session_id))
            )
          )
      )
  `);
};

/**
 * Idempotently adds Pokémon progression & evolution columns to `workbench_agents`:
 * - `exp_tokens`: monotonically accumulated non-cached tokens across sessions
 * - `session_token_snapshots_json`: `{ [sessionId]: lastObservedNonCachedTokens }` watermark map
 * - `everstone`: 1 to lock current Pokémon form and hide evolution prompts
 */
const addWorkbenchAgentsEvolutionColumns = (db: Database): void => {
  if (!tableExists(db, 'workbench_agents')) return;
  const columnNames = getTableInfo(db, 'workbench_agents').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'workbench_agents', columnNames, 'exp_tokens', 'INTEGER NOT NULL DEFAULT 0');
  addColumnToTableIfNotExists(
    db,
    'workbench_agents',
    columnNames,
    'session_token_snapshots_json',
    "TEXT NOT NULL DEFAULT '{}'",
  );
  addColumnToTableIfNotExists(db, 'workbench_agents', columnNames, 'everstone', 'INTEGER NOT NULL DEFAULT 0');
};

/**
 * Idempotently upgrades `workbench_project_members` from the legacy 3-column primary key
 * `(project_node_id, project_id, agent_id)` to the 4-column composite primary key
 * `(project_node_id, project_id, agent_node_id, agent_id)` inside a transaction without losing rows.
 */
const upgradeWorkbenchProjectMembersPrimaryKey = (db: Database, backupGuard: MigrationBackupGuard): void => {
  if (!tableExists(db, 'workbench_project_members')) {
    return;
  }

  const tableInfo = getTableInfo(db, 'workbench_project_members');
  const columnNames = tableInfo.map((column) => column.name);
  const pkColumns = tableInfo
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);

  const hasCompositeFourColumnPk =
    pkColumns.length === 4
    && pkColumns[0] === 'project_node_id'
    && pkColumns[1] === 'project_id'
    && pkColumns[2] === 'agent_node_id'
    && pkColumns[3] === 'agent_id';

  if (hasCompositeFourColumnPk) {
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('workbench_project_members');
  console.log(
    'Running migration: Rebuilding workbench_project_members table to 4-column primary key (project_node_id, project_id, agent_node_id, agent_id)',
  );

  const projectNodeExpr = columnNames.includes('project_node_id')
    ? "COALESCE(NULLIF(trim(project_node_id), ''), 'local')"
    : "'local'";
  const agentNodeExpr = columnNames.includes('agent_node_id')
    ? "COALESCE(NULLIF(trim(agent_node_id), ''), 'local')"
    : "'local'";
  const memberRoleExpr = columnNames.includes('member_role')
    ? "COALESCE(NULLIF(trim(member_role), ''), 'member')"
    : "'member'";
  const joinedAtExpr = columnNames.includes('joined_at')
    ? 'COALESCE(joined_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';
  const unboundAtExpr = columnNames.includes('unbound_at') ? 'unbound_at' : 'NULL';

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS workbench_project_members__new');
    db.exec(`
      CREATE TABLE workbench_project_members__new (
        project_node_id TEXT NOT NULL DEFAULT 'local',
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_node_id TEXT NOT NULL DEFAULT 'local',
        member_role TEXT NOT NULL DEFAULT 'member',
        joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        unbound_at DATETIME,
        PRIMARY KEY (project_node_id, project_id, agent_node_id, agent_id)
      )
    `);
    db.exec(`
      INSERT OR REPLACE INTO workbench_project_members__new (
        project_node_id, project_id, agent_id, agent_node_id, member_role, joined_at, unbound_at
      )
      SELECT
        ${projectNodeExpr},
        project_id,
        agent_id,
        ${agentNodeExpr},
        ${memberRoleExpr},
        ${joinedAtExpr},
        ${unboundAtExpr}
      FROM workbench_project_members
    `);
    db.exec('DROP TABLE workbench_project_members');
    db.exec('ALTER TABLE workbench_project_members__new RENAME TO workbench_project_members');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workbench_project_members_agent
        ON workbench_project_members(agent_node_id, agent_id, unbound_at)
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workbench_project_members_project
        ON workbench_project_members(project_node_id, project_id, unbound_at)
    `);
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/**
 * Safely upgrades `workbench_tasks` from the legacy 3-state status CHECK constraint
 * (`in_progress`, `done`, `archived`) to the FRIDAY 2.0 5-state constraint
 * (`todo`, `in_progress`, `in_review`, `done`, `archived`) and adds `assignee_agent_id`.
 * Uses `PRAGMA foreign_keys = OFF` during table rebuild so child rows in
 * `workbench_task_repos`, `workbench_task_sessions`, `workbench_task_checklist`,
 * and `workbench_task_artifacts` are never cascaded/dropped.
 */
const upgradeWorkbenchTasksSchema = (db: Database, backupGuard: MigrationBackupGuard): void => {
  if (!tableExists(db, 'workbench_tasks')) {
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    return;
  }

  const tableMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workbench_tasks'")
    .get() as { sql?: string } | undefined;
  const tableSql = tableMeta?.sql ?? '';
  const columnNames = getTableInfo(db, 'workbench_tasks').map((column) => column.name);
  const hasFiveStateStatusCheck = tableSql.includes("'todo'") && tableSql.includes("'in_review'");
  const hasAssigneeAgentId = columnNames.includes('assignee_agent_id');
  const hasAssigneeNodeId = columnNames.includes('assignee_node_id');
  const hasAvatar = columnNames.includes('avatar');

  if (hasFiveStateStatusCheck && hasAssigneeAgentId) {
    if (!hasAvatar) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'avatar', 'TEXT');
    }
    if (!hasAssigneeNodeId) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'assignee_node_id', 'TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee ON workbench_tasks(node_id, assignee_agent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee_node ON workbench_tasks(node_id, assignee_node_id, assignee_agent_id)');
    return;
  }

  if (hasFiveStateStatusCheck && !hasAssigneeAgentId) {
    addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'assignee_agent_id', 'TEXT');
    if (!hasAssigneeNodeId) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'assignee_node_id', 'TEXT');
    }
    if (!hasAvatar) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'avatar', 'TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee ON workbench_tasks(node_id, assignee_agent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee_node ON workbench_tasks(node_id, assignee_node_id, assignee_agent_id)');
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('workbench_tasks');
  console.log('Running migration: Rebuilding workbench_tasks table for 5-state status CHECK constraint and assignee_agent_id');
  const assigneeExpr = hasAssigneeAgentId ? 'assignee_agent_id' : 'NULL';
  const assigneeNodeExpr = hasAssigneeNodeId ? 'assignee_node_id' : 'NULL';
  const sortOrderExpr = columnNames.includes('sort_order') ? 'COALESCE(sort_order, 0)' : '0';
  const descriptionExpr = columnNames.includes('description') ? "COALESCE(description, '')" : "''";
  const projectAvatarExpr = hasAvatar ? 'avatar' : 'NULL';
  const avatarExpr = columnNames.includes('avatar_pokemon_id') ? 'avatar_pokemon_id' : 'NULL';
  const taskDirExpr = columnNames.includes('task_dir') ? "COALESCE(task_dir, '')" : "''";

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS workbench_tasks__new');
    db.exec(`
      CREATE TABLE workbench_tasks__new (
        node_id TEXT NOT NULL DEFAULT 'local',
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        parent_id TEXT,
        status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('todo', 'in_progress', 'in_review', 'done', 'archived')),
        priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
        sort_order INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '',
        avatar TEXT,
        avatar_pokemon_id INTEGER,
        assignee_agent_id TEXT,
        assignee_node_id TEXT,
        task_dir TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (node_id, id)
      )
    `);
    db.exec(`
      INSERT INTO workbench_tasks__new (
        node_id, id, title, parent_id, status, priority, sort_order,
        description, avatar, avatar_pokemon_id, assignee_agent_id, assignee_node_id, task_dir, created_at, updated_at
      )
      SELECT
        node_id,
        id,
        title,
        parent_id,
        CASE
          WHEN status IN ('todo', 'in_progress', 'in_review', 'done', 'archived') THEN status
          ELSE 'in_progress'
        END,
        CASE
          WHEN priority IN ('low', 'medium', 'high') THEN priority
          ELSE 'medium'
        END,
        ${sortOrderExpr},
        ${descriptionExpr},
        ${projectAvatarExpr},
        ${avatarExpr},
        ${assigneeExpr},
        ${assigneeNodeExpr},
        ${taskDirExpr},
        COALESCE(created_at, CURRENT_TIMESTAMP),
        COALESCE(updated_at, CURRENT_TIMESTAMP)
      FROM workbench_tasks
    `);
    db.exec('DROP TABLE workbench_tasks');
    db.exec('ALTER TABLE workbench_tasks__new RENAME TO workbench_tasks');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_node_status ON workbench_tasks(node_id, status, priority, updated_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_parent ON workbench_tasks(node_id, parent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee ON workbench_tasks(node_id, assignee_agent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee_node ON workbench_tasks(node_id, assignee_node_id, assignee_agent_id)');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/** Migrate both local identity and replicated history before rebuilding any derived records. */
function migrateAgentIdentity(db: Database, backup: MigrationBackupGuard): void {
  const tables = ['workbench_agents', 'replicated_agents'].filter((table) =>
    tableExists(db, table) && getTableInfo(db, table).some((column) => column.name === 'role'),
  );
  const legacyTemplates = getTableInfo(db, 'workbench_agent_templates').some((column) => column.name === 'kind');
  for (const table of tables) backup.ensureBackupBeforeDestructiveMigration(table);
  if (legacyTemplates) backup.ensureBackupBeforeDestructiveMigration('workbench_agent_templates');

  db.transaction(() => {
    for (const table of tables) {
      db.exec(`
        ALTER TABLE ${table} ADD COLUMN is_coordinator INTEGER NOT NULL DEFAULT 0 CHECK (is_coordinator IN (0, 1));
        UPDATE ${table} SET is_coordinator = 1 WHERE trim(role) = '总控';
        ALTER TABLE ${table} DROP COLUMN role;
      `);
    }
    if (legacyTemplates) {
      db.exec(`
        ALTER TABLE workbench_agent_templates RENAME TO old_agent_templates;
        CREATE TABLE workbench_agent_templates (
          id TEXT PRIMARY KEY NOT NULL CHECK (id = '__global__'),
          content TEXT NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO workbench_agent_templates (id, content, created_at, updated_at)
          SELECT id, content, created_at, updated_at FROM old_agent_templates WHERE id = '__global__';
        DROP TABLE old_agent_templates;
        DELETE FROM app_config WHERE key = 'workbench_agent_templates_seeded_v1';
      `);
    }
    // An offline peer may request pre-upgrade operations. Preserve sequence numbers and JSON booleans.
    if ((tables.length || legacyTemplates) && tableExists(db, 'sync_ops')) {
      db.exec(`
        UPDATE sync_ops SET payload_json = json_remove(json_set(payload_json, '$.isCoordinator',
          json(CASE WHEN trim(json_extract(payload_json, '$.role')) = '总控' THEN 'true' ELSE 'false' END)), '$.role')
        WHERE domain = 'agent' AND json_valid(payload_json) AND json_type(payload_json, '$.role') IS NOT NULL;
      `);
    }
    db.prepare('INSERT OR IGNORE INTO workbench_agent_templates (id, content) VALUES (?, ?)')
      .run(GLOBAL_AGENT_TEMPLATE_ID, DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT);
  })();
}

type LegacyDmParticipantJson = {
  key?: unknown;
  kind?: unknown;
  nodeId?: unknown;
  nodeName?: unknown;
  taskId?: unknown;
  taskTitle?: unknown;
  sessionId?: unknown;
  sessionLabel?: unknown;
  agentId?: unknown;
  memberRole?: unknown;
  avatarPokemonId?: unknown;
  label?: unknown;
};

type MigrationAgentRow = {
  id: string;
  node_id: string;
  name: string;
  is_coordinator: number;
  session_id: string | null;
  avatar_pokemon_id: number | null;
  status: string;
  updated_at: string;
};

type LegacyDmKeyParsed =
  | { kind: 'user'; key: 'user:local' }
  | { kind: 'agent'; key: string; nodeId: string; agentId: string }
  | { kind: 'session'; key: string; nodeId: string; taskId: string; sessionId: string }
  | { kind: 'task'; key: string; nodeId: string; taskId: string };

const parseLegacyDmParticipantKey = (rawKey: string): LegacyDmKeyParsed | null => {
  const key = rawKey.trim();
  if (key === 'user:local') {
    return { kind: 'user', key: 'user:local' };
  }
  if (key.startsWith('agent:')) {
    const rest = key.slice('agent:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const nodeId = rest.slice(0, sep).trim();
    const agentId = rest.slice(sep + 1).trim();
    if (!nodeId || !agentId) return null;
    return { kind: 'agent', key: `agent:${nodeId}:${agentId}`, nodeId, agentId };
  }
  if (key.startsWith('session:')) {
    const rest = key.slice('session:'.length);
    const first = rest.indexOf(':');
    if (first <= 0) return null;
    const second = rest.indexOf(':', first + 1);
    if (second <= first + 1 || second === rest.length - 1) return null;
    const nodeId = rest.slice(0, first).trim();
    const taskId = rest.slice(first + 1, second).trim();
    const sessionId = rest.slice(second + 1).trim();
    if (!nodeId || !taskId || !sessionId) return null;
    return { kind: 'session', key, nodeId, taskId, sessionId };
  }
  if (key.startsWith('task:')) {
    const rest = key.slice('task:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const nodeId = rest.slice(0, sep).trim();
    const taskId = rest.slice(sep + 1).trim();
    if (!nodeId || !taskId) return null;
    return { kind: 'task', key, nodeId, taskId };
  }
  return null;
};

const buildCanonicalDmIdForMigration = (keyA: string, keyB: string): string => {
  const [first, second] = [keyA, keyB].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return `dm:${first}__${second}`;
};

const formatDmTitleForMigration = (participants: Array<{ key: string; kind: string; taskId?: string; label: string }>): string => {
  const ordered = [...participants].sort((a, b) => {
    const rank = (p: { kind: string; taskId?: string }) => {
      if (p.kind === 'user') return 0;
      if (p.kind === 'owner' || p.taskId === '_friday') return 1;
      return 2;
    };
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return ordered.map((p) => p.label).join(' ↔ ');
};

/**
 * Idempotently merges legacy session-/task-keyed DM channels (`dm:session:...`, `dm:task:...`)
 * whose participants resolve to known `workbench_agents` (or carry `agentId`) into canonical
 * agent-keyed DM channels (`dm:agent:<nodeId>:<agentId>__user:local` or `dm:agent:...__agent:...`),
 * migrating `group_messages`, `group_cursors` (using `MAX(last_message_id)`), and IM bridge bindings.
 * Consumed by `runMigrations` and database migration tests.
 */
export const migrateSessionDmsToAgentDms = (
  db: Database,
  backupGuard?: MigrationBackupGuard,
): { migratedCount: number } => {
  if (!tableExists(db, 'group_channels') || !tableExists(db, 'group_messages')) {
    return { migratedCount: 0 };
  }

  const candidateRows = db
    .prepare(`
      SELECT id, kind, title, participants_json, created_at, updated_at
      FROM group_channels
      WHERE kind = 'dm'
        AND (
          id LIKE 'dm:session:%'
          OR id LIKE '%__session:%'
          OR id LIKE 'dm:task:%'
          OR id LIKE '%__task:%'
        )
      ORDER BY created_at ASC, id ASC
    `)
    .all() as Array<{
      id: string;
      kind: string;
      title: string;
      participants_json: string;
      created_at: string;
      updated_at: string;
    }>;

  if (candidateRows.length === 0) {
    return { migratedCount: 0 };
  }

  const hasAgentsTable = tableExists(db, 'workbench_agents');
  const agents: MigrationAgentRow[] = hasAgentsTable
    ? (db
        .prepare(`
          SELECT id, node_id, name, is_coordinator, session_id, avatar_pokemon_id, status, updated_at
          FROM workbench_agents
          ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, updated_at DESC
        `)
        .all() as MigrationAgentRow[])
    : [];

  const agentByNodeAndId = new Map<string, MigrationAgentRow>();
  const agentByNodeAndSession = new Map<string, MigrationAgentRow>();
  const coordinatorsByNode = new Map<string, MigrationAgentRow[]>();

  for (const agent of agents) {
    const nodeKey = (agent.node_id?.trim() || 'local').toLowerCase();
    const idKey = `${nodeKey}:${agent.id.trim().toLowerCase()}`;
    if (!agentByNodeAndId.has(idKey)) {
      agentByNodeAndId.set(idKey, agent);
    }
    const sid = agent.session_id?.trim().toLowerCase();
    if (sid) {
      const sessionKey = `${nodeKey}:${sid}`;
      if (!agentByNodeAndSession.has(sessionKey)) {
        agentByNodeAndSession.set(sessionKey, agent);
      }
    }
    if (agent.is_coordinator === 1 || agent.id.trim() === '_friday') {
      const list = coordinatorsByNode.get(nodeKey) ?? [];
      list.push(agent);
      coordinatorsByNode.set(nodeKey, list);
    }
  }

  const msgCols = getTableInfo(db, 'group_messages').map((c) => c.name);
  const hasMsgAgentId = msgCols.includes('agent_id');
  const findMsgAgentBySessionStmt = hasMsgAgentId
    ? db.prepare(`
        SELECT agent_id
        FROM group_messages
        WHERE channel_id = ?
          AND LOWER(TRIM(node_id)) = ?
          AND session_id IS NOT NULL
          AND LOWER(TRIM(session_id)) = ?
          AND agent_id IS NOT NULL
          AND TRIM(agent_id) <> ''
        ORDER BY id DESC
        LIMIT 1
      `)
    : null;
  const findMsgAgentByTaskStmt = hasMsgAgentId
    ? db.prepare(`
        SELECT agent_id
        FROM group_messages
        WHERE channel_id = ?
          AND LOWER(TRIM(node_id)) = ?
          AND task_id = ?
          AND agent_id IS NOT NULL
          AND TRIM(agent_id) <> ''
        ORDER BY id DESC
        LIMIT 1
      `)
    : null;

  const countChannelOriginMessagesStmt = db.prepare(`
    SELECT
      COUNT(*) AS total_count,
      SUM(CASE WHEN LOWER(TRIM(node_id)) = 'local' THEN 1 ELSE 0 END) AS local_count
    FROM group_messages
    WHERE channel_id = ?
  `);

  const resolveCoordinatorForNode = (
    nodeId: string,
    hintLabel?: string | null,
  ): MigrationAgentRow | null => {
    const coords = coordinatorsByNode.get(nodeId.toLowerCase()) ?? [];
    if (coords.length === 0) return null;
    const activeCoords = coords.filter((c) => c.status !== 'archived');
    const pool = activeCoords.length > 0 ? activeCoords : coords;
    const cleanHint = hintLabel?.trim().toLowerCase() || '';
    if (cleanHint) {
      const byExactName = pool.find((c) => c.name.trim().toLowerCase() === cleanHint);
      if (byExactName) return byExactName;
      const suffixMatch = cleanHint.match(/星期五\s*[·-]\s*(.+)$/);
      if (suffixMatch?.[1]) {
        const suffix = suffixMatch[1].trim();
        const bySuffix = pool.find((c) => c.id.toLowerCase().endsWith(`-${suffix}`));
        if (bySuffix) return bySuffix;
      }
    }
    if (pool.length === 1) return pool[0];
    return pool.find((c) => c.id === '_friday' || c.id.endsWith('-high')) ?? pool[0] ?? null;
  };

  type MigrationPlanItem = {
    oldRow: (typeof candidateRows)[number];
    targetId: string;
    keyRemaps: Array<{ oldKey: string; newKey: string; agent: MigrationAgentRow | null; taskId: string | null }>;
    nextParticipants: Array<Record<string, unknown> & { key: string; kind: string; nodeId: string; label: string; taskId?: string }>;
  };

  const plans: MigrationPlanItem[] = [];

  for (const row of candidateRows) {
    const body = row.id.slice('dm:'.length);
    const sepIdx = body.indexOf('__');
    if (sepIdx <= 0 || sepIdx + 2 >= body.length) continue;
    const rawKeyA = body.slice(0, sepIdx).trim();
    const rawKeyB = body.slice(sepIdx + 2).trim();
    const parsedA = parseLegacyDmParticipantKey(rawKeyA);
    const parsedB = parseLegacyDmParticipantKey(rawKeyB);
    if (!parsedA || !parsedB) continue;

    let rawParticipants: LegacyDmParticipantJson[] = [];
    try {
      const parsedJson = JSON.parse(row.participants_json);
      if (Array.isArray(parsedJson)) {
        rawParticipants = parsedJson as LegacyDmParticipantJson[];
      }
    } catch {
      rawParticipants = [];
    }

    const findMatchingParticipant = (parsed: LegacyDmKeyParsed): LegacyDmParticipantJson | undefined => {
      const exact = rawParticipants.find((p) => typeof p.key === 'string' && p.key.trim() === parsed.key);
      if (exact) return exact;
      if (parsed.kind === 'session') {
        return rawParticipants.find(
          (p) =>
            typeof p.nodeId === 'string'
            && p.nodeId.trim().toLowerCase() === parsed.nodeId.toLowerCase()
            && typeof p.sessionId === 'string'
            && p.sessionId.trim().toLowerCase() === parsed.sessionId.toLowerCase(),
        );
      }
      if (parsed.kind === 'task') {
        return rawParticipants.find(
          (p) =>
            typeof p.nodeId === 'string'
            && p.nodeId.trim().toLowerCase() === parsed.nodeId.toLowerCase()
            && typeof p.taskId === 'string'
            && p.taskId.trim() === parsed.taskId,
        );
      }
      return undefined;
    };

    const resolveEndpoint = (
      parsed: LegacyDmKeyParsed,
    ): {
      nextKey: string;
      changed: boolean;
      resolvedAgentId: string | null;
      agentRow: MigrationAgentRow | null;
      existingParticipant?: LegacyDmParticipantJson;
    } => {
      const existingParticipant = findMatchingParticipant(parsed);
      if (parsed.kind === 'user') {
        return { nextKey: 'user:local', changed: false, resolvedAgentId: null, agentRow: null, existingParticipant };
      }
      if (parsed.kind === 'agent') {
        const agentRow = agentByNodeAndId.get(`${parsed.nodeId.toLowerCase()}:${parsed.agentId.toLowerCase()}`) ?? null;
        return {
          nextKey: parsed.key,
          changed: false,
          resolvedAgentId: parsed.agentId,
          agentRow,
          existingParticipant,
        };
      }

      const nodeLower = parsed.nodeId.toLowerCase();
      let resolvedAgentId: string | null =
        typeof existingParticipant?.agentId === 'string' && existingParticipant.agentId.trim()
          ? existingParticipant.agentId.trim()
          : null;
      let agentRow: MigrationAgentRow | null = resolvedAgentId
        ? (agentByNodeAndId.get(`${nodeLower}:${resolvedAgentId.toLowerCase()}`) ?? null)
        : null;

      if (!resolvedAgentId && parsed.kind === 'session') {
        const bySession = agentByNodeAndSession.get(`${nodeLower}:${parsed.sessionId.toLowerCase()}`);
        if (bySession) {
          resolvedAgentId = bySession.id;
          agentRow = bySession;
        }
      }

      if (!resolvedAgentId && parsed.kind === 'session' && findMsgAgentBySessionStmt) {
        const msgMatch = findMsgAgentBySessionStmt.get(
          row.id,
          nodeLower,
          parsed.sessionId.toLowerCase(),
        ) as { agent_id?: string } | undefined;
        if (msgMatch?.agent_id?.trim()) {
          resolvedAgentId = msgMatch.agent_id.trim();
          agentRow = agentByNodeAndId.get(`${nodeLower}:${resolvedAgentId.toLowerCase()}`) ?? null;
        }
      }

      if (!resolvedAgentId && parsed.kind === 'task') {
        const byDirectId = agentByNodeAndId.get(`${nodeLower}:${parsed.taskId.toLowerCase()}`);
        if (byDirectId) {
          resolvedAgentId = byDirectId.id;
          agentRow = byDirectId;
        } else if (findMsgAgentByTaskStmt) {
          const msgMatch = findMsgAgentByTaskStmt.get(row.id, nodeLower, parsed.taskId) as
            | { agent_id?: string }
            | undefined;
          if (msgMatch?.agent_id?.trim()) {
            resolvedAgentId = msgMatch.agent_id.trim();
            agentRow = agentByNodeAndId.get(`${nodeLower}:${resolvedAgentId.toLowerCase()}`) ?? null;
          }
        }
      }

      if (!resolvedAgentId && parsed.taskId === '_friday') {
        let allowCoordinatorFallback = true;
        if (nodeLower === 'local') {
          const originCounts = countChannelOriginMessagesStmt.get(row.id) as
            | { total_count?: number; local_count?: number | null }
            | undefined;
          const totalCount = Number(originCounts?.total_count ?? 0);
          const localCount = Number(originCounts?.local_count ?? 0);
          // If the channel already has messages yet NONE originated from 'local',
          // never fall back to binding/merging it into the local coordinator.
          if (totalCount > 0 && localCount === 0) {
            allowCoordinatorFallback = false;
          }
        }
        if (allowCoordinatorFallback) {
          const hintLabel =
            (typeof existingParticipant?.sessionLabel === 'string' ? existingParticipant.sessionLabel : null)
            ?? (typeof existingParticipant?.label === 'string' ? existingParticipant.label : null);
          const coord = resolveCoordinatorForNode(parsed.nodeId, hintLabel);
          if (coord) {
            resolvedAgentId = coord.id;
            agentRow = coord;
          }
        }
      }

      if (!resolvedAgentId) {
        return {
          nextKey: parsed.key,
          changed: false,
          resolvedAgentId: null,
          agentRow: null,
          existingParticipant,
        };
      }

      return {
        nextKey: `agent:${parsed.nodeId}:${resolvedAgentId}`,
        changed: true,
        resolvedAgentId,
        agentRow,
        existingParticipant,
      };
    };

    const resolvedA = resolveEndpoint(parsedA);
    const resolvedB = resolveEndpoint(parsedB);
    if (!resolvedA.changed && !resolvedB.changed) continue;
    if (resolvedA.nextKey === resolvedB.nextKey) continue;

    const targetId = buildCanonicalDmIdForMigration(resolvedA.nextKey, resolvedB.nextKey);
    if (targetId === row.id) continue;

    const buildNextParticipant = (
      parsed: LegacyDmKeyParsed,
      resolved: ReturnType<typeof resolveEndpoint>,
    ): Record<string, unknown> & { key: string; kind: string; nodeId: string; label: string; taskId?: string } => {
      const prev = resolved.existingParticipant;
      if (parsed.kind === 'user') {
        return {
          key: 'user:local',
          kind: 'user',
          nodeId: 'local',
          label: typeof prev?.label === 'string' && prev.label.trim() ? prev.label.trim() : '我',
        };
      }
      const agent = resolved.agentRow;
      const agentId = resolved.resolvedAgentId;
      const isCoord =
        agent?.is_coordinator === 1
        || agentId === '_friday'
        || (parsed.kind !== 'agent' && parsed.taskId === '_friday')
        || prev?.kind === 'owner';
      const taskId = isCoord
        ? '_friday'
        : (parsed.kind === 'agent'
            ? (typeof prev?.taskId === 'string' && prev.taskId.trim() ? prev.taskId.trim() : parsed.agentId)
            : parsed.taskId);
      const sessionId =
        agent?.session_id?.trim()
        || (parsed.kind === 'session' ? parsed.sessionId : null)
        || (typeof prev?.sessionId === 'string' && prev.sessionId.trim() ? prev.sessionId.trim() : null);
      const label =
        agent?.name?.trim()
        || (typeof prev?.label === 'string' && prev.label.trim() ? prev.label.trim() : null)
        || agentId
        || taskId;
      const avatarPokemonId =
        typeof agent?.avatar_pokemon_id === 'number' && Number.isInteger(agent.avatar_pokemon_id) && agent.avatar_pokemon_id > 0
          ? agent.avatar_pokemon_id
          : (typeof prev?.avatarPokemonId === 'number' && Number.isInteger(prev.avatarPokemonId) && prev.avatarPokemonId > 0
              ? prev.avatarPokemonId
              : undefined);
      const nodeName = typeof prev?.nodeName === 'string' && prev.nodeName.trim() ? prev.nodeName.trim() : undefined;
      const taskTitle = typeof prev?.taskTitle === 'string' && prev.taskTitle.trim() ? prev.taskTitle.trim() : undefined;
      return {
        key: resolved.nextKey,
        kind: isCoord ? 'owner' : (resolved.nextKey.startsWith('session:') ? 'session' : 'task'),
        nodeId: parsed.nodeId,
        ...(nodeName ? { nodeName } : {}),
        taskId,
        ...(taskTitle ? { taskTitle } : {}),
        ...(agentId ? { agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
        label,
      };
    };

    const nextParticipants = [
      buildNextParticipant(parsedA, resolvedA),
      buildNextParticipant(parsedB, resolvedB),
    ].sort((a, b) => a.key.localeCompare(b.key));

    const keyRemaps: MigrationPlanItem['keyRemaps'] = [];
    if (resolvedA.changed) {
      keyRemaps.push({
        oldKey: parsedA.key,
        newKey: resolvedA.nextKey,
        agent: resolvedA.agentRow,
        taskId: parsedA.kind === 'session' || parsedA.kind === 'task' ? parsedA.taskId : null,
      });
    }
    if (resolvedB.changed) {
      keyRemaps.push({
        oldKey: parsedB.key,
        newKey: resolvedB.nextKey,
        agent: resolvedB.agentRow,
        taskId: parsedB.kind === 'session' || parsedB.kind === 'task' ? parsedB.taskId : null,
      });
    }

    plans.push({
      oldRow: row,
      targetId,
      keyRemaps,
      nextParticipants,
    });
  }

  if (plans.length === 0) {
    return { migratedCount: 0 };
  }

  backupGuard?.ensureBackupBeforeDestructiveMigration('group_channels');
  console.log(`Running migration: Consolidating ${plans.length} legacy session/task DM channel(s) into canonical dm:agent:* channels`);

  const hasGroupCursors = tableExists(db, 'group_cursors');
  const hasImBindings = tableExists(db, 'im_channel_bindings');
  const hasImSettings = tableExists(db, 'im_bridge_settings');
  const nowIso = new Date().toISOString();

  const runTx = db.transaction(() => {
    const upsertCursorStmt = hasGroupCursors
      ? db.prepare(`
          INSERT INTO group_cursors (reader_id, last_message_id, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(reader_id) DO UPDATE SET
            last_message_id = MAX(group_cursors.last_message_id, excluded.last_message_id),
            updated_at = CASE
              WHEN group_cursors.updated_at < excluded.updated_at THEN excluded.updated_at
              ELSE group_cursors.updated_at
            END
        `)
      : null;
    const deleteCursorStmt = hasGroupCursors
      ? db.prepare('DELETE FROM group_cursors WHERE reader_id = ?')
      : null;

    for (const plan of plans) {
      const oldId = plan.oldRow.id;
      const targetId = plan.targetId;
      const oldStillExists = db
        .prepare('SELECT id, created_at, updated_at FROM group_channels WHERE id = ?')
        .get(oldId) as { id: string; created_at: string; updated_at: string } | undefined;
      if (!oldStillExists) continue;

      const targetRow = db
        .prepare('SELECT id, created_at, updated_at FROM group_channels WHERE id = ?')
        .get(targetId) as { id: string; created_at: string; updated_at: string } | undefined;
      const nextTitle = formatDmTitleForMigration(plan.nextParticipants);
      const nextParticipantsJson = JSON.stringify(plan.nextParticipants);

      if (!targetRow) {
        db.prepare(`
          UPDATE group_channels
          SET id = ?, title = ?, participants_json = ?
          WHERE id = ?
        `).run(targetId, nextTitle, nextParticipantsJson, oldId);
      } else {
        db.prepare(`
          UPDATE group_channels
          SET title = ?,
              participants_json = ?,
              created_at = CASE WHEN created_at > ? THEN ? ELSE created_at END,
              updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
          WHERE id = ?
        `).run(
          nextTitle,
          nextParticipantsJson,
          oldStillExists.created_at,
          oldStillExists.created_at,
          oldStillExists.updated_at,
          oldStillExists.updated_at,
          targetId,
        );
        db.prepare('DELETE FROM group_channels WHERE id = ?').run(oldId);
      }

      db.prepare('UPDATE group_messages SET channel_id = ? WHERE channel_id = ?').run(targetId, oldId);

      if (hasGroupCursors && upsertCursorStmt && deleteCursorStmt) {
        const cursorSuffix = `@${oldId}`;
        const matchingCursors = db
          .prepare("SELECT reader_id, last_message_id, updated_at FROM group_cursors WHERE reader_id LIKE ? ESCAPE '\\'")
          .all(`%@${escapeSqlLikePattern(oldId)}`) as Array<{
            reader_id: string;
            last_message_id: number;
            updated_at: string;
          }>;
        for (const cursorRow of matchingCursors) {
          if (!cursorRow.reader_id.endsWith(cursorSuffix)) continue;
          const readerPrefix = cursorRow.reader_id.slice(0, -cursorSuffix.length);
          const nextCursorKey = `${readerPrefix}@${targetId}`;
          const cursorUpdatedAt = cursorRow.updated_at || nowIso;
          upsertCursorStmt.run(nextCursorKey, cursorRow.last_message_id, cursorUpdatedAt);

          // Mirror agent-level & current-session cursor so migrated agents never re-wake on already-read history.
          const matchedRemap = plan.keyRemaps.find((r) => r.oldKey === readerPrefix);
          if (matchedRemap) {
            upsertCursorStmt.run(`${matchedRemap.newKey}@${targetId}`, cursorRow.last_message_id, cursorUpdatedAt);
            const latestSid = matchedRemap.agent?.session_id?.trim();
            if (latestSid && matchedRemap.taskId) {
              const latestSessionKey = `session:local:${matchedRemap.taskId}:${latestSid}`;
              upsertCursorStmt.run(`${latestSessionKey}@${targetId}`, cursorRow.last_message_id, cursorUpdatedAt);
            }
          }
          deleteCursorStmt.run(cursorRow.reader_id);
        }
      }

      if (hasImBindings) {
        const oldBindings = db
          .prepare('SELECT id, platform FROM im_channel_bindings WHERE friday_channel_id = ?')
          .all(oldId) as Array<{ id: number; platform: string }>;
        for (const binding of oldBindings) {
          const conflictingTarget = db
            .prepare('SELECT id FROM im_channel_bindings WHERE platform = ? AND friday_channel_id = ? LIMIT 1')
            .get(binding.platform, targetId) as { id: number } | undefined;
          if (conflictingTarget) {
            db.prepare('DELETE FROM im_channel_bindings WHERE id = ?').run(binding.id);
          } else {
            db.prepare(
              'UPDATE im_channel_bindings SET friday_channel_id = ?, updated_at = ? WHERE id = ?',
            ).run(targetId, nowIso, binding.id);
          }
        }
      }

      if (hasImSettings) {
        db.prepare(
          'UPDATE im_bridge_settings SET p2p_target_channel_id = ?, updated_at = ? WHERE p2p_target_channel_id = ?',
        ).run(targetId, nowIso, oldId);
      }
    }
  });

  runTx();
  return { migratedCount: plans.length };
};

/**
 * Idempotently recalculates `replicated_agents.level` and `replicated_agents.exp` from
 * `total_tokens` using the active `calcAgentProgression` formula so online and offline cached
 * peers immediately reflect progression rate updates (e.g. v3.4.2 2,000 tokens = 1 EXP)
 * without bumping CRDT `rev` / `updated_hlc`.
 */
const recalculateReplicatedAgentsProgression = (db: Database): void => {
  if (!tableExists(db, 'replicated_agents')) return;
  const rows = db
    .prepare(
      `SELECT owner_peer_id, agent_id, avatar_pokemon_id, level, exp, total_tokens, everstone
         FROM replicated_agents
        WHERE total_tokens > 0 OR level <> 1 OR exp <> 0`,
    )
    .all() as Array<{
    owner_peer_id: string;
    agent_id: string;
    avatar_pokemon_id: number | null;
    level: number;
    exp: number;
    total_tokens: number;
    everstone: number;
  }>;

  if (rows.length === 0) return;

  const updateStmt = db.prepare(
    `UPDATE replicated_agents
        SET level = ?, exp = ?
      WHERE owner_peer_id = ? AND agent_id = ?`,
  );

  const tx = db.transaction(() => {
    for (const row of rows) {
      const totalTokens = Number.isFinite(row.total_tokens) && row.total_tokens > 0 ? Math.floor(row.total_tokens) : 0;
      const prog = calcAgentProgression(totalTokens, row.avatar_pokemon_id, row.everstone === 1);
      if (row.level !== prog.level || row.exp !== prog.exp) {
        updateStmt.run(prog.level, prog.exp, row.owner_peer_id, row.agent_id);
      }
    }
  });
  tx();
};

export const runMigrations = (db: Database) => {
  try {
    const backupGuard = createMigrationBackupGuard(db);
    const usersTableInfo = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    const userColumnNames = usersTableInfo.map((column) => column.name);

    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_name', 'TEXT');
    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_email', 'TEXT');
    addColumnToTableIfNotExists(
      db,
      'users',
      userColumnNames,
      'has_completed_onboarding',
      'BOOLEAN DEFAULT 0'
    );

    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(USER_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL);
    addSupersededTranscriptPathColumn(db);
    addSupersededReasonColumn(db);

    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    rebuildProjectsTableWithPrimaryKeySchema(db, backupGuard);

    migrateLegacyWorkspaceTableIntoProjects(db);
    rebuildSessionsTableWithProjectSchema(db, backupGuard);
    migrateLegacySessionNames(db, backupGuard);
    addProviderSessionIdMapping(db);
    addSessionModelColumn(db);
    addSessionEffortColumn(db);
    addForkedFromSessionIdColumn(db);
    // Create after legacy session-table repairs so the foreign key names the canonical app id.
    db.exec(SESSION_PINS_TABLE_SCHEMA_SQL);
    ensureProjectsForSessionPaths(db);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    addGroupChannelsAvatarColumn(db);
    addGroupChannelsProjectRefColumns(db);
    addGroupChannelsProjectStatusColumn(db);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    addGroupMessagesChannelIdColumn(db);
    addGroupMessagesAttachmentsJsonColumn(db);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    upgradeWorkbenchTasksSchema(db, backupGuard);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    addWorkbenchAgentsEvolutionColumns(db);
    {
      const agentCols = getTableInfo(db, 'workbench_agents').map((col) => col.name);
      addColumnToTableIfNotExists(db, 'workbench_agents', agentCols, 'model', 'TEXT');
      addColumnToTableIfNotExists(db, 'workbench_agents', agentCols, 'reasoning_effort', 'TEXT');
      addColumnToTableIfNotExists(db, 'workbench_agents', agentCols, 'service_tier', 'TEXT');
      addColumnToTableIfNotExists(db, 'workbench_agents', agentCols, 'pending_handoff_path', 'TEXT');
      addColumnToTableIfNotExists(
        db,
        'workbench_agents',
        agentCols,
        'pending_handoff_attempts',
        'INTEGER NOT NULL DEFAULT 0',
      );
      const historyCols = getTableInfo(db, 'agent_session_history').map((col) => col.name);
      addColumnToTableIfNotExists(db, 'agent_session_history', historyCols, 'model', 'TEXT');
      addColumnToTableIfNotExists(db, 'agent_session_history', historyCols, 'reasoning_effort', 'TEXT');
      addColumnToTableIfNotExists(db, 'agent_session_history', historyCols, 'service_tier', 'TEXT');
    }
    addGroupMessagesAgentIdColumn(db);
    addGroupMessagesAvatarPokemonIdColumn(db);
    upgradeWorkbenchProjectMembersPrimaryKey(db, backupGuard);
    migrateAgentIdentity(db, backupGuard);
    db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);
    migrateSessionDmsToAgentDms(db, backupGuard);

    // FRIDAY v3.0.0 Local-First schema tables & columns (pure DDL; legacy data conversion lives in standalone migrate-v2-to-v3.ts).
    const groupChannelCols = (db.prepare('PRAGMA table_info(group_channels)').all() as TableInfoRow[]).map((c) => c.name);
    addColumnToTableIfNotExists(db, 'group_channels', groupChannelCols, 'rev', 'INTEGER NOT NULL DEFAULT 1');
    addColumnToTableIfNotExists(db, 'group_channels', groupChannelCols, 'deleted_at', 'TEXT');
    addColumnToTableIfNotExists(db, 'group_channels', groupChannelCols, 'updated_hlc', "TEXT NOT NULL DEFAULT ''");
    addColumnToTableIfNotExists(db, 'group_channels', groupChannelCols, 'hidden', 'INTEGER NOT NULL DEFAULT 0');
    const addedDefaultResponder = !groupChannelCols.includes('default_responder');
    addColumnToTableIfNotExists(db, 'group_channels', groupChannelCols, 'default_responder', 'TEXT');

    const groupMsgCols = (db.prepare('PRAGMA table_info(group_messages)').all() as TableInfoRow[]).map((c) => c.name);
    addColumnToTableIfNotExists(db, 'group_messages', groupMsgCols, 'sort_key', "TEXT NOT NULL DEFAULT ''");
    addColumnToTableIfNotExists(db, 'group_messages', groupMsgCols, 'deleted_at', 'TEXT');
    const addedDeliveryMode = !groupMsgCols.includes('delivery_mode');
    addColumnToTableIfNotExists(db, 'group_messages', groupMsgCols, 'delivery_mode', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_group_messages_channel_sort_key ON group_messages(channel_id, sort_key DESC)');
    db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
    if (addedDefaultResponder && tableExists(db, 'sync_ops')) {
      const channelRows = db
        .prepare('SELECT id FROM group_channels WHERE default_responder IS NULL')
        .all() as Array<{ id: string }>;
      const selectLatestChannelOp = db.prepare(
        `SELECT payload_json FROM sync_ops
         WHERE domain = 'channel' AND entity_key = ? AND op_type = 'upsert'
         ORDER BY hlc DESC, local_change_seq DESC
         LIMIT 1`,
      );
      const updateResponder = db.prepare(
        'UPDATE group_channels SET default_responder = ? WHERE id = ? AND default_responder IS NULL',
      );
      for (const row of channelRows) {
        const opRow = selectLatestChannelOp.get(row.id) as { payload_json: string } | undefined;
        if (!opRow?.payload_json) continue;
        try {
          const parsed = JSON.parse(opRow.payload_json) as Record<string, unknown>;
          if (typeof parsed.defaultResponder === 'string' && parsed.defaultResponder.trim()) {
            updateResponder.run(parsed.defaultResponder.trim(), row.id);
          }
        } catch {
          // Ignore malformed historical sync_ops payloads.
        }
      }
    }
    if (addedDeliveryMode && tableExists(db, 'sync_ops')) {
      const msgOps = db
        .prepare(
          `SELECT entity_key, payload_json FROM sync_ops
           WHERE domain = 'message' AND op_type = 'append' AND payload_json LIKE '%deliveryMode%'`,
        )
        .all() as Array<{ entity_key: string; payload_json: string }>;
      const updateDeliveryMode = db.prepare(
        'UPDATE group_messages SET delivery_mode = ? WHERE msg_uid = ? AND delivery_mode IS NULL',
      );
      for (const opRow of msgOps) {
        try {
          const parsed = JSON.parse(opRow.payload_json) as Record<string, unknown>;
          if (parsed.deliveryMode === 'status') {
            const uid = typeof parsed.msgUid === 'string' && parsed.msgUid.trim()
              ? parsed.msgUid.trim()
              : opRow.entity_key;
            updateDeliveryMode.run('status', uid);
          }
        } catch {
          // Ignore malformed historical sync_ops payloads.
        }
      }
    }
    {
      const repAgentCols = getTableInfo(db, 'replicated_agents').map((col) => col.name);
      const addedServiceTier = !repAgentCols.includes('service_tier');
      addColumnToTableIfNotExists(db, 'replicated_agents', repAgentCols, 'model', 'TEXT');
      addColumnToTableIfNotExists(db, 'replicated_agents', repAgentCols, 'reasoning_effort', 'TEXT');
      addColumnToTableIfNotExists(db, 'replicated_agents', repAgentCols, 'service_tier', 'TEXT');
      if (addedServiceTier && tableExists(db, 'sync_ops')) {
        // Backfill newly added `replicated_agents.service_tier` from the latest local `sync_ops`
        // agent upsert frame to avoid upgrade-order gaps when producer upgraded before consumer.
        const rowsToBackfill = db
          .prepare('SELECT owner_peer_id, agent_id FROM replicated_agents WHERE service_tier IS NULL')
          .all() as Array<{ owner_peer_id: string; agent_id: string }>;
        const selectLatestOp = db.prepare(
          `SELECT payload_json FROM sync_ops
           WHERE domain = 'agent' AND entity_key = ? AND op_type = 'upsert'
           ORDER BY hlc DESC, local_change_seq DESC
           LIMIT 1`,
        );
        const updateTier = db.prepare(
          'UPDATE replicated_agents SET service_tier = ? WHERE owner_peer_id = ? AND agent_id = ? AND service_tier IS NULL',
        );
        for (const row of rowsToBackfill) {
          const opRow = selectLatestOp.get(`${row.owner_peer_id}:${row.agent_id}`) as
            | { payload_json: string }
            | undefined;
          if (!opRow?.payload_json) continue;
          try {
            const parsed = JSON.parse(opRow.payload_json) as Record<string, unknown>;
            if (typeof parsed.serviceTier === 'string' && parsed.serviceTier.trim()) {
              updateTier.run(parsed.serviceTier.trim().toLowerCase(), row.owner_peer_id, row.agent_id);
            }
          } catch {
            // Ignore malformed historical sync_ops payloads.
          }
        }
      }
    }
    recalculateReplicatedAgentsProgression(db);

    db.exec('CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_provider_session_id ON sessions(provider_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project_path ON sessions(project_path)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_is_archived ON sessions(isArchived)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_starred ON projects(isStarred)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_archived ON projects(isArchived)');

    if (tableExists(db, 'workspace_original_paths')) {
      backupGuard.ensureBackupBeforeDestructiveMigration('workspace_original_paths');
    }
    const dropLegacyObjects = db.transaction(() => {
      db.exec('DROP INDEX IF EXISTS idx_session_names_lookup');
      db.exec('DROP INDEX IF EXISTS idx_sessions_workspace_path');
      db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_is_starred');
      db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_workspace_id');

      if (tableExists(db, 'workspace_original_paths')) {
        console.log('Running migration: Dropping legacy workspace_original_paths table');
        db.exec('DROP TABLE workspace_original_paths');
      }
    });
    dropLegacyObjects();

    db.exec(LAST_SCANNED_AT_SQL);
    console.log('Database migrations completed successfully');
  } catch (error: any) {
    console.error('Error running migrations:', error.message);
    throw error;
  }
};
