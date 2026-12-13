import type { WebSocket } from 'ws';

import { EditorSyncBridge } from '@/modules/editor-sync/editor-sync.bridge.js';
import { createEditorSyncRouter } from '@/modules/editor-sync/editor-sync.routes.js';
import {
  createEditorSyncService,
  type EditorSyncServiceOptions,
} from '@/modules/editor-sync/editor-sync.service.js';
import { handleEditorSyncWebSocketConnection } from '@/modules/editor-sync/editor-sync.ws.js';

export { EditorSyncBridge } from '@/modules/editor-sync/editor-sync.bridge.js';
export {
  buildEditorIpcAddress,
  computeFileRev,
  SAFE_SYNC_SESSION_ID_REGEX,
  sanitizeSyncSessionId,
  validateEditorSyncPath,
  type EditorSyncPathPolicyOptions,
  type EditorSyncPathValidation,
} from '@/modules/editor-sync/editor-sync.path-policy.js';
export { createEditorSyncRouter } from '@/modules/editor-sync/editor-sync.routes.js';
export {
  buildEditorLaunchCommand,
  createEditorSyncService,
  listEditorBinaryCandidates,
  quotePosixArg,
  quotePowerShellArg,
  type EditorSyncService,
  type EditorSyncServiceOptions,
  type ProbeBinaryFn,
  type ProbeBinaryResult,
} from '@/modules/editor-sync/editor-sync.service.js';
export type {
  ActiveEditorKind,
  EditorBridgeConnectionState,
  EditorCapabilities,
  EditorKind,
  EditorSyncClientMessage,
  EditorSyncServerMessage,
  EditorSyncSessionRecord,
  PrepareEditorSyncInput,
  PrepareEditorSyncResult,
} from '@/modules/editor-sync/editor-sync.types.js';
export { handleEditorSyncWebSocketConnection } from '@/modules/editor-sync/editor-sync.ws.js';
export { encodeMsgpack, isMsgpackExt, MsgpackDecoder, type MsgpackExt } from '@/modules/editor-sync/msgpack.js';
export { NvimRpcClient } from '@/modules/editor-sync/nvim-rpc-client.js';

export function createEditorSyncModule(options: EditorSyncServiceOptions = {}) {
  const service = createEditorSyncService(options);
  const bridge = new EditorSyncBridge({ service });
  const router = createEditorSyncRouter(service);

  return {
    service,
    bridge,
    router,
    handleWebSocketConnection: (ws: WebSocket) => handleEditorSyncWebSocketConnection(ws, bridge),
    dispose: () => bridge.disposeAll(),
  };
}
