export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export {
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/schema.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
// groupChatDb / createGroupChatRepository: used by group-chat module and tests to persist group channels, messages & cursors.
export {
  createGroupChatRepository,
  groupChatDb,
  resolveChannelCursorKey,
} from '@/modules/database/repositories/group-chat.db.js';
export type { GroupChatRepository } from '@/modules/database/repositories/group-chat.db.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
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
  buildRoleTemplateId,
  createWorkbenchAgentsRepository,
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
  DEFAULT_ROLE_AGENT_TEMPLATES,
  GLOBAL_AGENT_TEMPLATE_ID,
  TEMPLATES_SEEDED_CONFIG_KEY,
  workbenchAgentsDb,
} from '@/modules/database/repositories/agents.db.js';
export type {
  BindProjectMemberDbInput,
  CreateWorkbenchAgentDbInput,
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
