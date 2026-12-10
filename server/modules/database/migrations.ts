import fs from 'node:fs';

import type { Database } from 'better-sqlite3';

import {
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
  DEFAULT_ROLE_AGENT_TEMPLATES,
  GLOBAL_AGENT_TEMPLATE_ID,
  TEMPLATES_SEEDED_CONFIG_KEY,
  buildRoleTemplateId,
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
  USER_PREFERENCES_TABLE_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/schema.js';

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

const tableExists = (db: Database, tableName: string): boolean =>
  Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );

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
  const hasAvatar = columnNames.includes('avatar');

  if (hasFiveStateStatusCheck && hasAssigneeAgentId) {
    if (!hasAvatar) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'avatar', 'TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee ON workbench_tasks(node_id, assignee_agent_id)');
    return;
  }

  if (hasFiveStateStatusCheck && !hasAssigneeAgentId) {
    addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'assignee_agent_id', 'TEXT');
    if (!hasAvatar) {
      addColumnToTableIfNotExists(db, 'workbench_tasks', columnNames, 'avatar', 'TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_workbench_tasks_assignee ON workbench_tasks(node_id, assignee_agent_id)');
    return;
  }

  backupGuard.ensureBackupBeforeDestructiveMigration('workbench_tasks');
  console.log('Running migration: Rebuilding workbench_tasks table for 5-state status CHECK constraint and assignee_agent_id');
  const assigneeExpr = hasAssigneeAgentId ? 'assignee_agent_id' : 'NULL';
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
        task_dir TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (node_id, id)
      )
    `);
    db.exec(`
      INSERT INTO workbench_tasks__new (
        node_id, id, title, parent_id, status, priority, sort_order,
        description, avatar, avatar_pokemon_id, assignee_agent_id, task_dir, created_at, updated_at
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
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

const seedDefaultAgentTemplatesIfNeeded = (db: Database): void => {
  if (!tableExists(db, 'workbench_agent_templates')) return;

  let alreadySeeded = false;
  if (tableExists(db, 'app_config')) {
    const marker = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(TEMPLATES_SEEDED_CONFIG_KEY) as { value?: string } | undefined;
    alreadySeeded = marker?.value === '1';
  }

  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM workbench_agent_templates')
    .get() as { cnt: number };

  if (alreadySeeded) {
    // Only guarantee `__global__` exists if somehow deleted directly; never resurrect user-deleted role templates.
    const hasGlobal = db
      .prepare('SELECT 1 AS found FROM workbench_agent_templates WHERE id = ?')
      .get(GLOBAL_AGENT_TEMPLATE_ID) as { found: number } | undefined;
    if (!hasGlobal) {
      db.prepare(`
        INSERT OR IGNORE INTO workbench_agent_templates (id, kind, role_name, content, sort_order)
        VALUES (?, 'global', '', ?, 0)
      `).run(GLOBAL_AGENT_TEMPLATE_ID, DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT);
    }
    return;
  }

  // First-time seed: insert global + 5 default role templates when table is empty (or missing defaults before first init).
  const runTx = db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO workbench_agent_templates (id, kind, role_name, content, sort_order)
      VALUES (?, 'global', '', ?, 0)
    `).run(GLOBAL_AGENT_TEMPLATE_ID, DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT);

    if (countRow.cnt === 0) {
      const insertRole = db.prepare(`
        INSERT OR IGNORE INTO workbench_agent_templates (id, kind, role_name, content, sort_order)
        VALUES (?, 'role', ?, ?, ?)
      `);
      for (const tpl of DEFAULT_ROLE_AGENT_TEMPLATES) {
        insertRole.run(buildRoleTemplateId(tpl.roleName), tpl.roleName, tpl.content, tpl.sortOrder);
      }
    }

    if (tableExists(db, 'app_config')) {
      db.prepare(`
        INSERT INTO app_config (key, value) VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET value = '1'
      `).run(TEMPLATES_SEEDED_CONFIG_KEY);
    }
  });
  runTx();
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
    addGroupMessagesAgentIdColumn(db);
    upgradeWorkbenchProjectMembersPrimaryKey(db, backupGuard);
    seedDefaultAgentTemplatesIfNeeded(db);
    db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);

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
