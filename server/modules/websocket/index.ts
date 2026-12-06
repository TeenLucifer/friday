export { WS_OPEN_STATE, connectedClients, broadcastToConnectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { verifyWebSocketClient } from './services/websocket-auth.service.js';
export {
  createDec2026SyncCoalescer,
  DEC_SYNC_END,
  DEC_SYNC_QUERY,
  DEC_SYNC_REPORT_RESET,
  DEC_SYNC_REPORT_SET,
  DEC_SYNC_START,
  getTrailingDec2026PrefixLength,
  type Dec2026SyncCoalescer,
  type Dec2026SyncCoalescerOptions,
  type Dec2026SyncEmitMeta,
} from './services/dec2026-sync.service.js';
export { chatRunRegistry, onRunSettled } from './services/chat-run-registry.service.js';
export {
  applyBrowserUserInputState,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  cleanupIdleUnboundDispatchPtys,
  DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS,
  DEFAULT_IDLE_PTY_TTL_MS,
  DEFAULT_MAX_HOT_PTYS,
  dispatchManagedPtySession,
  evictHotPtys,
  findManagedPtyBySessionId,
  formatBracketedPaste,
  getHotPtyLastActivityAt,
  getManagedPtySnapshot,
  handleShellConnection,
  isUserTypingActive,
  listAllManagedPtySnapshots,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  registerHotPtyProtectionCheck,
  resolveIdlePtyTtlMs,
  resolveMaxHotPtys,
  startHotPtyPoolSweeper,
  stopHotPtyPoolSweeper,
  subscribeManagedPtyLifecycle,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchProvider,
  type EvictHotPtysOptions,
  type EvictHotPtysResult,
  type HotPtyEvictionReason,
  type HotPtyEvictionRecord,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
} from './services/shell-websocket.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
