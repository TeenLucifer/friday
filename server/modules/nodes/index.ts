import type { WebSocket } from 'ws';

import {
  createNodeHttpProxyRouter,
  handleNodeShellProxyConnection,
} from '@/modules/nodes/nodes.proxy.js';
import { createNodesRouter } from '@/modules/nodes/nodes.routes.js';
import { createNodesService } from '@/modules/nodes/nodes.service.js';

export {
  buildProxyTargetUrl,
  createNodeHttpProxyRouter,
  handleNodeShellProxyConnection,
} from '@/modules/nodes/nodes.proxy.js';
export { createNodesRouter } from '@/modules/nodes/nodes.routes.js';
export {
  createNodesService,
  defaultProbeNode,
  deriveNodeDisplayName,
  getLocalMachineName,
  LOCAL_NODE_ID,
  sanitizeRemoteNode,
  validateNodeUrl,
} from '@/modules/nodes/nodes.service.js';

export type {
  CreateRemoteNodeInput,
  NodeProbeResult,
  NodesService,
  NodeTestInput,
  PublicNodeInfo,
  SelfPairingInfo,
  StoredRemoteNode,
  UpdateRemoteNodeInput,
} from '@/modules/nodes/nodes.service.js';

/** Composition root factory used by server/index.ts to mount /api/nodes, HTTP proxy and WS shell relay. */
export function createNodesModule(options: { serverPort?: number } = {}) {
  const service = createNodesService({ serverPort: options.serverPort });
  const router = createNodesRouter(service);
  const proxyRouter = createNodeHttpProxyRouter(service);
  return {
    service,
    router,
    proxyRouter,
    handleShellProxy: (ws: WebSocket, nodeId: string, search: string) =>
      handleNodeShellProxyConnection(ws, nodeId, search, service),
  };
}
