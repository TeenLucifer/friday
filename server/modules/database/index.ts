export { initializeDatabase } from '@/modules/database/init-db.js';
export {
  MIGRATION_MANIFEST_FILENAME,
  MigrateDataHomeError,
  migrateFridayDataHome,
  rewriteLegacyDataPath,
  rollbackFridayDataHomeMigration,
  runMigrateDataHomeCli,
  type MigrateDataHomeErrorCode,
  type MigrateDataHomeOptions,
  type MigrateDataHomeReport,
  type MigratedPathRewrites,
  type MigratedTableCounts,
  type RollbackDataHomeOptions,
  type RollbackDataHomeReport,
} from '@/modules/database/migrate-data-home.js';
export {
  migrateV210ToV300,
  type MigrateV210ToV300Options,
  type MigrateV210ToV300Report,
} from '@/modules/database/migrate-v2-to-v3.js';
export {
  closeConnection,
  getConnection,
  getDatabasePath,
  getDefaultLocalPeerId,
  setDefaultLocalPeerId,
} from '@/modules/database/connection.js';
export {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/schema.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
// groupChatDb / createGroupChatRepository: used by group-chat module and tests to persist group channels, messages & cursors.
export {
  createGroupChatRepository,
  groupChatDb,
  resolveChannelCursorKey,
} from '@/modules/database/repositories/group-chat.db.js';
export type { GroupChatRepository } from '@/modules/database/repositories/group-chat.db.js';
// projectsDb: used by Projects, Git, WebSocket, and provider modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist UI preferences.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
// workbenchTasksDb / createWorkbenchTasksRepository: SQLite-backed task ledger replacing task.yaml & chokidar.
export {
  createWorkbenchTasksRepository,
  workbenchTasksDb,
} from '@/modules/database/repositories/tasks.db.js';
export type {
  CreateWorkbenchTaskDbInput,
  ListWorkbenchTasksDbOptions,
  UpdateWorkbenchTaskDbPatch,
  WorkbenchTasksRepository,
} from '@/modules/database/repositories/tasks.db.js';
// workbenchAgentsDb / createWorkbenchAgentsRepository: FRIDAY 2.0 persistent agents & project membership ledger.
export {
  createWorkbenchAgentsRepository,
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
  GLOBAL_AGENT_TEMPLATE_ID,
  workbenchAgentsDb,
} from '@/modules/database/repositories/agents.db.js';
export type {
  AgentPendingHandoffRecord,
  AgentSessionHistoryDbRecord,
  BindProjectMemberDbInput,
  ConsumePendingHandoffResult,
  CreateWorkbenchAgentDbInput,
  InsertAgentSessionHistoryInput,
  ListWorkbenchAgentsDbOptions,
  RecordSessionTokensResult,
  UpdateWorkbenchAgentDbPatch,
  WorkbenchAgentsRepository,
} from '@/modules/database/repositories/agents.db.js';
// imBridgeDb / createImBridgeRepository: used by im-bridge module to persist Feishu settings, channel bindings & dedupe maps.
export {
  createImBridgeRepository,
  imBridgeDb,
} from '@/modules/database/repositories/im-bridge.db.js';
export type {
  CreateImChannelBindingInput,
  FeishuBridgeMode,
  ImBridgePlatform,
  ImBridgeRepository,
  ImBridgeSettingsRecord,
  ImChannelBindingRecord,
  ImChannelKind,
  ImMessageDirection,
  ImMessageMapRecord,
  ImSyncMode,
  UpdateImBridgeSettingsPatch,
  UpdateImChannelBindingPatch,
} from '@/modules/database/repositories/im-bridge.db.js';
