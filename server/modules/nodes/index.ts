import type { WebSocket } from 'ws';

import type { SyncOpRecord } from '@shared/sync-contract.js';
import { createLanDiscoveryService } from '@/modules/nodes/nodes.discovery.js';
import {
  buildUpstreamNodeWsUrl,
  createNodeHttpProxyRouter,
  handleNodeShellProxyConnection,
  handleNodeWsProxyConnection,
  type NodeWsProxyTargetPath,
} from '@/modules/nodes/nodes.proxy.js';
import { createNodesRouter } from '@/modules/nodes/nodes.routes.js';
import { createNodesService } from '@/modules/nodes/nodes.service.js';

export {
  computeLanBroadcastAddresses,
  createLanDiscoveryService,
  LAN_DISCOVERY_BEACON_INTERVAL_MS,
  LAN_DISCOVERY_DEFAULT_PORT,
  LAN_DISCOVERY_MULTICAST_ADDR,
  LAN_DISCOVERY_PEER_TTL_MS,
  parseDiscoveryBeacon,
} from '@/modules/nodes/nodes.discovery.js';
export type {
  DiscoveredLanPeer,
  LanDiscoveryBeacon,
  LanDiscoveryOptions,
  LanDiscoveryService,
} from '@/modules/nodes/nodes.discovery.js';
export {
  buildProxyTargetUrl,
  buildUpstreamNodeWsUrl,
  createNodeHttpProxyRouter,
  handleNodeShellProxyConnection,
  handleNodeWsProxyConnection,
  type NodeWsProxyTargetPath,
} from '@/modules/nodes/nodes.proxy.js';
export { createNodesRouter, type NodesRouterOptions } from '@/modules/nodes/nodes.routes.js';
export {
  collectLocalLanUrls,
  createNodesService,
  defaultProbeNode,
  defaultSendPeerHandshake,
  deriveNodeDisplayName,
  getLocalMachineName,
  isValidPeerId,
  sanitizeRemoteNode,
  validateNodeUrl,
} from '@/modules/nodes/nodes.service.js';

export type {
  CreateRemoteNodeInput,
  NodeProbeResult,
  NodesService,
  NodeStatusChangedEvent,
  NodeTestInput,
  PeerHandshakeInput,
  PeerHandshakeResult,
  PeerHandshakeSender,
  PublicNodeInfo,
  SelfPairingInfo,
  StoredRemoteNode,
  UpdateRemoteNodeInput,
} from '@/modules/nodes/nodes.service.js';

/** Composition root factory used by server/index.ts to mount /api/nodes, HTTP proxy, LAN discovery and WS shell relay. */
export function createNodesModule(options: { serverPort?: number } = {}) {
  let onSyncOpsReceivedHandler: ((ops: SyncOpRecord[]) => void) | null = null;
  const service = createNodesService({ serverPort: options.serverPort });
  const discovery = createLanDiscoveryService({ nodesService: service });
  const router = createNodesRouter(service, { discovery });
  const proxyRouter = createNodeHttpProxyRouter(service, {
    getOnSyncOpsReceived: () => onSyncOpsReceivedHandler,
  });
  return {
    service,
    discovery,
    router,
    proxyRouter,
    setOnSyncOpsReceived: (handler: ((ops: SyncOpRecord[]) => void) | null) => {
      onSyncOpsReceivedHandler = handler;
    },
    start: () => {
      discovery.start();
      void service.syncPairedPeersOnBoot().catch(() => undefined);
    },
    stop: () => {
      discovery.stop();
    },
    handleShellProxy: (ws: WebSocket, nodeId: string, search: string) =>
      handleNodeShellProxyConnection(ws, nodeId, search, service),
    handleWsProxy: (ws: WebSocket, nodeId: string, targetPath: NodeWsProxyTargetPath, search: string) =>
      handleNodeWsProxyConnection(ws, nodeId, targetPath, search, service),
  };
}
