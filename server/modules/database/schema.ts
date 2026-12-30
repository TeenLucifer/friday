const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 *
 * Clearing a session's context leaves a provider session behind the same way,
 * with one difference recorded in \`reason\`: that transcript is still part of
 * the conversation the user sees, only no longer part of what the model reads.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    -- Why the session left it. 'edit' transcripts are a discarded version of
    -- the conversation and are never shown again; 'context_cleared' ones are
    -- earlier parts of the same conversation, still read back as its history.
    reason TEXT NOT NULL DEFAULT 'edit',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/** Database initialization and migrations create the per-user session bookmarks. */
export const SESSION_PINS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pins (
    pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    UNIQUE(user_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_pins_user_order ON session_pins(user_id, pin_id DESC);
`;

/** Database initialization and migrations create the multi-channel registry (main group + transparent DMs). */
export const GROUP_CHANNELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_channels (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
    title TEXT NOT NULL,
    avatar TEXT,
    project_node_id TEXT,
    project_id TEXT,
    project_status TEXT,
    participants_json TEXT NOT NULL DEFAULT '[]',
    rev INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    updated_hlc TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    default_responder TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_group_channels_updated ON group_channels(updated_at DESC);
-- NOTE: idx_group_channels_project_ref is created in migrations after upgrading legacy group_channels tables.
INSERT OR IGNORE INTO group_channels (id, kind, title, participants_json)
VALUES ('group', 'group', '总工作群', '[]');
`;

/** Database initialization and migrations create the shared agent group chat message ledger. */
export const GROUP_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msg_uid TEXT NOT NULL UNIQUE,
    sort_key TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT 'group',
    sender_type TEXT NOT NULL CHECK (sender_type IN ('owner', 'member', 'user', 'system')),
    sender_name TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    node_name TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    task_title TEXT,
    agent_id TEXT,
    session_id TEXT,
    provider TEXT,
    avatar_pokemon_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('report', 'chat', 'system_fallback')),
    background TEXT,
    conclusion TEXT,
    content TEXT NOT NULL DEFAULT '',
    artifacts_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    mentions_json TEXT NOT NULL DEFAULT '[]',
    needs_user_attention INTEGER NOT NULL DEFAULT 0,
    delivery_mode TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_group_messages_created ON group_messages(id DESC);
CREATE INDEX IF NOT EXISTS idx_group_messages_task_session ON group_messages(task_id, session_id, id DESC);
-- NOTE: idx_group_messages_channel_id, idx_group_messages_channel_timeline, and idx_group_messages_channel_sort_key are created in migrations after upgrading legacy group_messages tables.
`;

/** Database initialization and migrations create per-reader monotonic read cursors for group chat. */
export const GROUP_CURSORS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_cursors (
    reader_id TEXT PRIMARY KEY NOT NULL,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

/** Database initialization and migrations create the SQLite-backed workbench task tables. */
export const WORKBENCH_TASKS_TABLES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workbench_tasks (
    node_id TEXT NOT NULL DEFAULT '',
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
);
CREATE INDEX IF NOT EXISTS idx_workbench_tasks_node_status ON workbench_tasks(node_id, status, priority, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workbench_tasks_parent ON workbench_tasks(node_id, parent_id);
-- NOTE: idx_workbench_tasks_assignee is created in migrations after upgrading legacy workbench_tasks tables.

CREATE TABLE IF NOT EXISTS workbench_task_repos (
    node_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    PRIMARY KEY (node_id, task_id, repo_name),
    FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workbench_task_sessions (
    node_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    label TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (node_id, task_id, provider, session_id),
    FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workbench_task_sessions_task ON workbench_task_sessions(node_id, task_id, created_at ASC);

CREATE TABLE IF NOT EXISTS workbench_task_checklist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workbench_task_checklist_task ON workbench_task_checklist(node_id, task_id, sort_order ASC, id ASC);

CREATE TABLE IF NOT EXISTS workbench_task_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL,
    path TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (node_id, task_id) REFERENCES workbench_tasks(node_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workbench_task_artifacts_task ON workbench_task_artifacts(node_id, task_id, id ASC);
`;

/** Database initialization and migrations create the FRIDAY 2.0 Agent registry and Project<->Agent membership tables. */
export const WORKBENCH_AGENTS_TABLES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workbench_agents (
    id TEXT PRIMARY KEY NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    is_coordinator INTEGER NOT NULL DEFAULT 0 CHECK (is_coordinator IN (0, 1)),
    provider TEXT NOT NULL DEFAULT 'agy',
    model TEXT,
    reasoning_effort TEXT,
    service_tier TEXT,
    session_id TEXT,
    avatar_pokemon_id INTEGER,
    exp_tokens INTEGER NOT NULL DEFAULT 0,
    session_token_snapshots_json TEXT NOT NULL DEFAULT '{}',
    everstone INTEGER NOT NULL DEFAULT 0,
    workspace_dir TEXT NOT NULL DEFAULT '',
    launch_cwd TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    pending_handoff_path TEXT,
    pending_handoff_attempts INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_workbench_agents_node_status ON workbench_agents(node_id, status, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_agents_node_provider_session
    ON workbench_agents(node_id, provider, session_id)
    WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_session_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    model TEXT,
    reasoning_effort TEXT,
    service_tier TEXT,
    transcript_path TEXT,
    handoff_path TEXT,
    exp_tokens INTEGER NOT NULL DEFAULT 0,
    switch_reason TEXT NOT NULL DEFAULT 'engine_switch',
    started_at TEXT,
    ended_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_session_history_agent
    ON agent_session_history(agent_id, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_session_history_native
    ON agent_session_history(node_id, provider, session_id, agent_id);

CREATE TABLE IF NOT EXISTS workbench_project_members (
    project_node_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_node_id TEXT NOT NULL DEFAULT '',
    member_role TEXT NOT NULL DEFAULT 'member',
    joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    unbound_at DATETIME,
    PRIMARY KEY (project_node_id, project_id, agent_node_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_workbench_project_members_agent
    ON workbench_project_members(agent_node_id, agent_id, unbound_at);
CREATE INDEX IF NOT EXISTS idx_workbench_project_members_project
    ON workbench_project_members(project_node_id, project_id, unbound_at);

CREATE TABLE IF NOT EXISTS workbench_agent_templates (
    id TEXT PRIMARY KEY NOT NULL CHECK (id = '__global__'),
    content TEXT NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

/** Database initialization and migrations create the FRIDAY <-> External IM (Feishu) bridge tables. */
export const IM_BRIDGE_TABLES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS im_bridge_settings (
    platform TEXT PRIMARY KEY NOT NULL DEFAULT 'feishu',
    enabled INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'lark-cli' CHECK (mode IN ('lark-cli', 'sdk')),
    app_id TEXT NOT NULL DEFAULT '',
    app_secret TEXT NOT NULL DEFAULT '',
    owner_open_id TEXT NOT NULL DEFAULT '',
    owner_name TEXT NOT NULL DEFAULT '',
    default_sync_mode TEXT NOT NULL DEFAULT 'all' CHECK (default_sync_mode IN ('all', 'important')),
    p2p_target_channel_id TEXT NOT NULL DEFAULT 'group',
    p2p_chat_id TEXT,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS im_channel_bindings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL DEFAULT 'feishu',
    friday_channel_id TEXT NOT NULL,
    friday_channel_title TEXT NOT NULL DEFAULT '',
    friday_channel_kind TEXT NOT NULL DEFAULT 'project' CHECK (friday_channel_kind IN ('group', 'project', 'dm')),
    external_chat_id TEXT NOT NULL,
    external_chat_name TEXT NOT NULL DEFAULT '',
    sync_mode TEXT NOT NULL DEFAULT 'all' CHECK (sync_mode IN ('all', 'important')),
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (platform, friday_channel_id),
    UNIQUE (platform, external_chat_id)
);
CREATE INDEX IF NOT EXISTS idx_im_channel_bindings_platform_enabled
    ON im_channel_bindings(platform, enabled, id ASC);

CREATE TABLE IF NOT EXISTS im_message_map (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL DEFAULT 'feishu',
    friday_msg_uid TEXT NOT NULL,
    external_msg_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (platform, friday_msg_uid, external_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_im_message_map_friday_uid
    ON im_message_map(platform, friday_msg_uid);
CREATE INDEX IF NOT EXISTS idx_im_message_map_external_id
    ON im_message_map(platform, external_msg_id);
`;

/** FRIDAY v3.0.0 Local-First Sync & Replicated Mirror Tables. */
export const SYNC_V3_TABLES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_ops (
    origin_peer_id TEXT NOT NULL,
    origin_epoch TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    hlc TEXT NOT NULL,
    domain TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    op_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    local_change_seq INTEGER NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (origin_peer_id, origin_epoch, origin_seq)
);
CREATE INDEX IF NOT EXISTS idx_sync_ops_local_change_seq ON sync_ops(local_change_seq ASC);
CREATE INDEX IF NOT EXISTS idx_sync_ops_domain_entity ON sync_ops(domain, entity_key);

CREATE TABLE IF NOT EXISTS sync_watermarks (
    origin_peer_id TEXT NOT NULL,
    origin_epoch TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (origin_peer_id, origin_epoch)
);

CREATE TABLE IF NOT EXISTS replicated_nodes (
    peer_id TEXT PRIMARY KEY NOT NULL,
    display_name TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 1,
    updated_hlc TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS replicated_agents (
    owner_peer_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    is_coordinator INTEGER NOT NULL DEFAULT 0 CHECK (is_coordinator IN (0, 1)),
    avatar_pokemon_id INTEGER,
    level INTEGER NOT NULL DEFAULT 1,
    exp INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    everstone INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    bound_session_id TEXT,
    provider TEXT NOT NULL DEFAULT 'agy',
    model TEXT,
    reasoning_effort TEXT,
    service_tier TEXT,
    rev INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    updated_hlc TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_peer_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_replicated_agents_owner ON replicated_agents(owner_peer_id, deleted_at, status);

CREATE TABLE IF NOT EXISTS replicated_tasks (
    owner_peer_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'in_progress',
    priority TEXT NOT NULL DEFAULT 'medium',
    sort_order INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    avatar TEXT,
    avatar_pokemon_id INTEGER,
    channel_id TEXT,
    repos_json TEXT NOT NULL DEFAULT '[]',
    assignee_peer_id TEXT,
    assignee_agent_id TEXT,
    rev INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    updated_hlc TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_peer_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_replicated_tasks_owner ON replicated_tasks(owner_peer_id, deleted_at, status);

CREATE TABLE IF NOT EXISTS replicated_subtasks (
    owner_peer_id TEXT NOT NULL,
    subtask_id TEXT NOT NULL,
    parent_task_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo',
    priority TEXT NOT NULL DEFAULT 'medium',
    sort_order INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    assignee_peer_id TEXT,
    assignee_agent_id TEXT,
    rev INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    updated_hlc TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_peer_id, subtask_id)
);
CREATE INDEX IF NOT EXISTS idx_replicated_subtasks_parent ON replicated_subtasks(owner_peer_id, parent_task_id, deleted_at);

CREATE TABLE IF NOT EXISTS replicated_task_members (
    project_owner_peer_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    agent_owner_peer_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    member_role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL DEFAULT '',
    unbound_at TEXT,
    rev INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    updated_hlc TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (project_owner_peer_id, project_id, agent_owner_peer_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_replicated_task_members_project ON replicated_task_members(project_owner_peer_id, project_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_replicated_task_members_agent ON replicated_task_members(agent_owner_peer_id, agent_id, deleted_at);

CREATE TABLE IF NOT EXISTS replicated_read_cursors (
    reader_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    last_read_sort_key TEXT NOT NULL DEFAULT '',
    updated_hlc TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (reader_id, channel_id)
);

CREATE TABLE IF NOT EXISTS sync_blobs (
    sha256 TEXT PRIMARY KEY NOT NULL,
    local_path TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'missing' CHECK (status IN ('ready', 'missing', 'fetching')),
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${GROUP_CHANNELS_TABLE_SCHEMA_SQL}

${GROUP_MESSAGES_TABLE_SCHEMA_SQL}

${GROUP_CURSORS_TABLE_SCHEMA_SQL}

${WORKBENCH_TASKS_TABLES_SCHEMA_SQL}

${WORKBENCH_AGENTS_TABLES_SCHEMA_SQL}

${IM_BRIDGE_TABLES_SCHEMA_SQL}

${SYNC_V3_TABLES_SCHEMA_SQL}
`;
