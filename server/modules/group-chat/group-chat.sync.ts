import crypto from 'node:crypto';

import { WebSocket, type ClientOptions } from 'ws';

import type { SyncOpRecord, SyncWatermarkEntry } from '@shared/sync-contract.js';
import type {
  GroupChatService,
  RemoteNodeMembersQueryOutcome,
} from '@/modules/group-chat/group-chat.service.js';
import {
  deriveNodeDisplayName,
  isValidPeerId,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import { isValidSha256, type SyncService } from '@/modules/sync/index.js';
import { attachWebSocketHeartbeat, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import type {
  GroupMemberPtyState,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types.js';

const DEFAULT_INITIAL_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_MEMBERS_RPC_TIMEOUT_MS = 2_500;
const MAX_MEMBERS_RPC_TIMEOUT_MS = 3_500;
const LAST_MEMBERS_CACHE_TTL_MS = 60_000;
const DEFAULT_REPLAY_BATCH_SIZE = 200;
const DEFAULT_MAX_REPLAY_BATCHES_PER_ROUND = 25;

export const GROUP_SYNC_CAPABILITY_SYNC_V3 = 'sync_v3';
export const GROUP_SYNC_CAPABILITY_MEMBERS_RPC = 'members_rpc';

const VALID_PTY_STATES = new Set<GroupMemberPtyState>(['running', 'idle', 'exited', 'external_locked', 'unknown']);

export type GroupSyncStatusSnapshot = {
  nodeId: string;
  peerId: string;
  displayName: string;
  url: string;
  state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  lastError: string | null;
};

export type GroupSyncSocketFactory = (
  url: string,
  options: ClientOptions,
) => WebSocket;

export type GroupChatSyncManagerDependencies = {
  groupChatService: GroupChatService;
  syncService: SyncService;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes' | 'onNodesChanged' | 'getSelfId'>
    & Partial<
      Pick<
        NodesService,
        | 'markNodeStatus'
        | 'isPeerOnline'
        | 'isPeerReachable'
        | 'updatePeerOnlineNeighbors'
        | 'clearPeerOnlineNeighbors'
        | 'listOnlineDirectPeerIds'
        | 'onNodeStatusChanged'
        | 'getSelfDisplayName'
        | 'getLocalPlatform'
        | 'getLocalLanUrls'
        | 'triggerPeerHandshake'
        | 'reconcilePeerUrlsFromSync'
      >
    >;
  createWebSocket?: GroupSyncSocketFactory;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  handshakeTimeoutMs?: number;
  membersRpcTimeoutMs?: number;
  replayBatchSize?: number;
  maxReplayBatchesPerRound?: number;
};

type PeerSocketEntry = {
  ws: WebSocket;
  direction: 'inbound' | 'outbound';
  peerId: string | null;
  displayName?: string;
  capabilities: Set<string>;
  greeted: boolean;
  connectedAt: number;
};

type OutboundNodeConnection = {
  node: StoredRemoteNode;
  ws: WebSocket | null;
  stopHeartbeat: (() => void) | null;
  state: GroupSyncStatusSnapshot['state'];
  handshakeComplete: boolean;
  remotePeerId: string | null;
  capabilities: Set<string>;
  attempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  lastError: string | null;
  stopped: boolean;
};

type PendingMemberRequest = {
  ws: WebSocket;
  peerId: string;
  nodeName: string;
  timer: ReturnType<typeof setTimeout>;
  settle: (outcome: RemoteNodeMembersQueryOutcome) => void;
};

/** Builds the remote `/ws/group-sync` WebSocket URL (`ws://` or `wss://`) from a stored node base URL. */
export function buildRemoteGroupSyncWsUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${wsProtocol}//${parsed.host}${basePath}/ws/group-sync`;
}

function sendJson(ws: WebSocket | null, payload: unknown): boolean {
  if (!ws || ws.readyState !== WS_OPEN_STATE) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function parseWatermarks(raw: unknown): SyncWatermarkEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SyncWatermarkEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const originPeerId = typeof obj.originPeerId === 'string' ? obj.originPeerId.trim() : '';
    const originEpoch = typeof obj.originEpoch === 'string' ? obj.originEpoch.trim() : '';
    const lastSeq = typeof obj.lastSeq === 'number' && Number.isFinite(obj.lastSeq)
      ? Math.max(0, Math.floor(obj.lastSeq))
      : 0;
    if (originPeerId && originEpoch) {
      out.push({ originPeerId, originEpoch, lastSeq });
    }
  }
  return out;
}

function parseSyncOp(raw: unknown): SyncOpRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const originPeerId = typeof obj.originPeerId === 'string' ? obj.originPeerId.trim() : '';
  const originEpoch = typeof obj.originEpoch === 'string' ? obj.originEpoch.trim() : '';
  const originSeq = typeof obj.originSeq === 'number' && Number.isInteger(obj.originSeq) ? obj.originSeq : 0;
  const hlc = typeof obj.hlc === 'string' ? obj.hlc.trim() : '';
  const domain = typeof obj.domain === 'string' ? obj.domain.trim() : '';
  const entityKey = typeof obj.entityKey === 'string' ? obj.entityKey.trim() : '';
  const opType = typeof obj.opType === 'string' ? obj.opType.trim() : '';
  const payload = obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
    ? (obj.payload as Record<string, unknown>)
    : {};
  if (!originPeerId || !originEpoch || originSeq <= 0 || !hlc || !domain || !entityKey || !opType) {
    return null;
  }
  return {
    originPeerId,
    originEpoch,
    originSeq,
    hlc,
    domain: domain as SyncOpRecord['domain'],
    entityKey,
    opType: opType as SyncOpRecord['opType'],
    payload,
  };
}

function sanitizeRemoteMembers(raw: unknown, fallbackPeerId: string, fallbackNodeName: string): GroupMemberRecord[] {
  if (!Array.isArray(raw)) return [];
  const results: GroupMemberRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const memberId = typeof obj.memberId === 'string' ? obj.memberId.trim() : '';
    const taskId = typeof obj.taskId === 'string' ? obj.taskId.trim() : '';
    if (!memberId || !taskId) continue;
    const rawState = typeof obj.state === 'string' ? obj.state.trim() : 'unknown';
    const state: GroupMemberPtyState = VALID_PTY_STATES.has(rawState as GroupMemberPtyState)
      ? (rawState as GroupMemberPtyState)
      : 'unknown';
    results.push({
      memberId,
      nodeId: typeof obj.nodeId === 'string' && obj.nodeId.trim() ? obj.nodeId.trim() : fallbackPeerId,
      nodeName: typeof obj.nodeName === 'string' && obj.nodeName.trim() ? obj.nodeName.trim() : fallbackNodeName,
      taskId,
      taskTitle: typeof obj.taskTitle === 'string' ? obj.taskTitle : taskId,
      taskStatus: (typeof obj.taskStatus === 'string' ? obj.taskStatus : 'in_progress') as GroupMemberRecord['taskStatus'],
      repos: Array.isArray(obj.repos) ? obj.repos.filter((r): r is string => typeof r === 'string') : [],
      sessionId: typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : null,
      ...(typeof obj.ptyKey === 'string' && obj.ptyKey.trim() ? { ptyKey: obj.ptyKey.trim() } : {}),
      provider: typeof obj.provider === 'string' ? obj.provider : 'agy',
      sessionLabel: typeof obj.sessionLabel === 'string' ? obj.sessionLabel : null,
      agentId: typeof obj.agentId === 'string' && obj.agentId.trim() ? obj.agentId.trim() : null,
      mentionId: typeof obj.mentionId === 'string' && obj.mentionId.trim() ? obj.mentionId.trim() : null,
      avatarPokemonId: typeof obj.avatarPokemonId === 'number' ? obj.avatarPokemonId : null,
      role: obj.role === 'owner' ? 'owner' : 'member',
      mentionHandle: typeof obj.mentionHandle === 'string' ? obj.mentionHandle : `@${taskId}`,
      alive: Boolean(obj.alive),
      busy: Boolean(obj.busy),
      state,
      ...(obj.userTypingActive === true ? { userTypingActive: true } : {}),
      lastMessageAt: typeof obj.lastMessageAt === 'string' ? obj.lastMessageAt : null,
      messageCount: typeof obj.messageCount === 'number' ? obj.messageCount : 0,
    });
  }
  return results;
}

function sanitizeRemoteUnassignedTasks(
  raw: unknown,
  fallbackPeerId: string,
  fallbackNodeName: string,
): GroupUnassignedTaskRecord[] {
  if (!Array.isArray(raw)) return [];
  const results: GroupUnassignedTaskRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const taskId = typeof obj.taskId === 'string' ? obj.taskId.trim() : '';
    if (!taskId) continue;
    results.push({
      nodeId: typeof obj.nodeId === 'string' && obj.nodeId.trim() ? obj.nodeId.trim() : fallbackPeerId,
      nodeName: typeof obj.nodeName === 'string' && obj.nodeName.trim() ? obj.nodeName.trim() : fallbackNodeName,
      taskId,
      taskTitle: typeof obj.taskTitle === 'string' ? obj.taskTitle : taskId,
      taskStatus: (typeof obj.taskStatus === 'string' ? obj.taskStatus : 'in_progress') as GroupUnassignedTaskRecord['taskStatus'],
      repos: Array.isArray(obj.repos) ? obj.repos.filter((r): r is string => typeof r === 'string') : [],
      role: obj.role === 'owner' ? 'owner' : 'member',
      mentionHandle: typeof obj.mentionHandle === 'string' ? obj.mentionHandle : `@${taskId}`,
    });
  }
  return results;
}

/**
 * FRIDAY v3.0.0 Decentralized Watermark-Vector Relay Sync Manager (`/ws/group-sync`).
 *
 * - Exchanges full watermark vectors across ALL known origins (including offline 3rd-party peers),
 *   enabling zero-contact A<->C then A<->B relay.
 * - Strictly separates `sync_batch` (`isReplay: true`, zero PTY wakeups) from `live_op` (`isReplay: false`).
 * - Immediately updates in-memory peer reachability on connect/disconnect (0ms greyout on disconnect).
 */
export function createGroupChatSyncManager(deps: GroupChatSyncManagerDependencies) {
  const { groupChatService, syncService, nodesService } = deps;
  const createSocket: GroupSyncSocketFactory = deps.createWebSocket ?? ((url, opts) => new WebSocket(url, opts));
  const initialBackoffMs = deps.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const defaultMembersRpcTimeoutMs = deps.membersRpcTimeoutMs ?? DEFAULT_MEMBERS_RPC_TIMEOUT_MS;
  const replayBatchSize = Math.max(1, Math.min(deps.replayBatchSize ?? DEFAULT_REPLAY_BATCH_SIZE, 1_000));
  const maxReplayBatchesPerRound = Math.max(
    1,
    Math.min(deps.maxReplayBatchesPerRound ?? DEFAULT_MAX_REPLAY_BATCHES_PER_ROUND, 100),
  );

  const inboundPeers = new Set<PeerSocketEntry>();
  const outboundConnections = new Map<string, OutboundNodeConnection>();
  const pendingMemberRequests = new Map<string, PendingMemberRequest>();
  const reportedNeighborsByPeer = new Map<string, Set<string>>();
  const lastMembersSnapshotByPeer = new Map<
    string,
    {
      nodeName: string;
      members: GroupMemberRecord[];
      unassignedTasks: GroupUnassignedTaskRecord[];
      updatedAtMs: number;
    }
  >();

  let started = false;
  let unsubscribeLocalOp: (() => void) | null = null;
  let unsubscribeNodesChanged: (() => void) | null = null;
  let unsubscribeNodeStatusChanged: (() => void) | null = null;
  let unsubscribeBlobReady: (() => void) | null = null;

  function extractSocketRemoteAddress(ws: WebSocket): string | undefined {
    const raw = (ws as unknown as { _socket?: { remoteAddress?: unknown } })._socket?.remoteAddress;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  function collectOnlineDirectNeighborPeerIds(): string[] {
    const selfPeerId = syncService.getSelfPeerId();
    const online = new Set<string>();
    for (const peer of inboundPeers) {
      if (peer.greeted && peer.peerId && peer.peerId !== selfPeerId && peer.ws.readyState === WS_OPEN_STATE) {
        online.add(peer.peerId);
      }
    }
    for (const conn of outboundConnections.values()) {
      if (!conn.handshakeComplete || !conn.ws || conn.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = (conn.remotePeerId || conn.node.peerId || conn.node.id || '').trim();
      if (peerId && peerId !== selfPeerId) {
        online.add(peerId);
      }
    }
    for (const peerId of nodesService?.listOnlineDirectPeerIds?.() ?? []) {
      const clean = peerId.trim();
      if (clean && clean !== selfPeerId) {
        online.add(clean);
      }
    }
    return [...online].sort();
  }

  function applyRemoteNeighborList(reporterPeerId: string, rawNeighbors: unknown): void {
    if (!Array.isArray(rawNeighbors)) return;
    const selfPeerId = syncService.getSelfPeerId();
    const cleanReporter = reporterPeerId.trim();
    if (!cleanReporter || cleanReporter === selfPeerId) return;
    const sanitized: string[] = [];
    const seen = new Set<string>();
    for (const item of rawNeighbors) {
      if (typeof item !== 'string') continue;
      const pid = item.trim();
      if (!pid || pid === selfPeerId || pid === cleanReporter || !isValidPeerId(pid) || seen.has(pid)) continue;
      seen.add(pid);
      sanitized.push(pid);
    }
    const prevSet = reportedNeighborsByPeer.get(cleanReporter);
    const changed = !(
      (prevSet ? prevSet.size : 0) === sanitized.length
      && sanitized.every((pid) => prevSet?.has(pid))
    );
    if (sanitized.length === 0) {
      reportedNeighborsByPeer.delete(cleanReporter);
    } else {
      reportedNeighborsByPeer.set(cleanReporter, new Set(sanitized));
    }
    const nodesChanged = nodesService?.updatePeerOnlineNeighbors?.(cleanReporter, sanitized) ?? false;
    if (changed || nodesChanged) {
      groupChatService.broadcastNodesUpdated?.();
    }
  }

  function clearRemoteNeighborList(reporterPeerId: string): void {
    const cleanReporter = reporterPeerId.trim();
    if (!cleanReporter) return;
    const hadLocal = reportedNeighborsByPeer.delete(cleanReporter);
    const hadNodes = nodesService?.clearPeerOnlineNeighbors?.(cleanReporter) ?? false;
    if (hadLocal || hadNodes) {
      groupChatService.broadcastNodesUpdated?.();
    }
  }

  function broadcastPeerNeighbors(excludePeerId?: string | null): void {
    const onlineNeighborPeerIds = collectOnlineDirectNeighborPeerIds();
    const frame = {
      type: 'peer_neighbors',
      peerId: syncService.getSelfPeerId(),
      onlineNeighborPeerIds,
    };
    const sentPeerIds = new Set<string>();
    const cleanExclude = excludePeerId?.trim() || '';

    for (const conn of outboundConnections.values()) {
      if (!conn.handshakeComplete || !conn.ws || conn.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = (conn.remotePeerId || conn.node.peerId || conn.node.id || '').trim();
      if (!peerId || peerId === cleanExclude || sentPeerIds.has(peerId)) continue;
      if (sendJson(conn.ws, frame)) {
        sentPeerIds.add(peerId);
      }
    }

    for (const peer of inboundPeers) {
      if (!peer.greeted || !peer.peerId || peer.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = peer.peerId.trim();
      if (!peerId || peerId === cleanExclude || sentPeerIds.has(peerId)) continue;
      if (sendJson(peer.ws, frame)) {
        sentPeerIds.add(peerId);
      }
    }
  }

  function isPeerReachable(peerId: string): boolean {
    const clean = peerId.trim();
    if (!clean) return false;
    if (clean === syncService.getSelfPeerId()) return true;
    if (hasAnyLiveConnectionForPeer(clean)) return true;
    if (nodesService?.isPeerReachable?.(clean)) return true;
    if (nodesService?.isPeerOnline?.(clean)) return true;
    for (const [reporterPeerId, neighbors] of reportedNeighborsByPeer.entries()) {
      if (neighbors.has(clean) && (hasAnyLiveConnectionForPeer(reporterPeerId) || nodesService?.isPeerOnline?.(reporterPeerId))) {
        return true;
      }
    }
    return false;
  }

  function buildHelloFrame(type: 'hello' | 'hello_ack'): Record<string, unknown> {
    const urls = nodesService?.getLocalLanUrls?.() ?? [];
    return {
      type,
      version: 3,
      peerId: syncService.getSelfPeerId(),
      instanceEpoch: syncService.getInstanceEpoch(),
      displayName: nodesService?.getSelfDisplayName?.() ?? syncService.getSelfPeerId(),
      platform: nodesService?.getLocalPlatform?.() ?? process.platform,
      ...(urls.length > 0 ? { urls } : {}),
      onlineNeighborPeerIds: collectOnlineDirectNeighborPeerIds(),
      watermarks: syncService.getWatermarks(),
      capabilities: [GROUP_SYNC_CAPABILITY_SYNC_V3, GROUP_SYNC_CAPABILITY_MEMBERS_RPC],
    };
  }

  function broadcastBlobReady(sha256: string, mimeType?: string): void {
    const clean = sha256.trim().toLowerCase();
    if (!isValidSha256(clean)) return;
    const sentPeerIds = new Set<string>();
    const frame = {
      type: 'blob_ready',
      sha256: clean,
      ...(mimeType ? { mimeType } : {}),
    };

    for (const conn of outboundConnections.values()) {
      if (!conn.handshakeComplete || !conn.ws || conn.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = conn.remotePeerId || conn.node.peerId || conn.node.id;
      if (sentPeerIds.has(peerId)) continue;
      if (sendJson(conn.ws, frame)) {
        sentPeerIds.add(peerId);
      }
    }

    for (const peer of inboundPeers) {
      if (!peer.greeted || peer.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = peer.peerId;
      if (peerId && sentPeerIds.has(peerId)) continue;
      if (sendJson(peer.ws, frame) && peerId) {
        sentPeerIds.add(peerId);
      }
    }
  }

  /** Streams all ops missing from `peerWatermarks` across ALL known origins (including 3rd-party offline peers). */
  function sendMissingOpsToPeer(ws: WebSocket, peerWatermarks: readonly SyncWatermarkEntry[], remotePeerId?: string | null): void {
    const workingWatermarks = peerWatermarks.map((wm) => ({ ...wm }));
    const wmIndex = new Map<string, SyncWatermarkEntry>();
    for (const wm of workingWatermarks) {
      wmIndex.set(`${wm.originPeerId}\0${wm.originEpoch}`, wm);
    }

    // Stream in bounded batches per round; if more remain (`hasMore: true`), receiver replies with
    // `sync_pull` carrying its updated watermarks to page smoothly until 100% caught up.
    for (let round = 0; round < maxReplayBatchesPerRound; round += 1) {
      if (ws.readyState !== WS_OPEN_STATE) break;
      // Fetch `replayBatchSize + 1` so `hasMore` is exact (never false-positive on exact multiples).
      const fetched = syncService.getOpsMissingForPeer(workingWatermarks, {
        limit: replayBatchSize + 1,
        ...(remotePeerId ? { excludeOriginPeerId: undefined } : {}),
      });
      if (fetched.length === 0) break;

      const hasMore = fetched.length > replayBatchSize;
      const batch = hasMore ? fetched.slice(0, replayBatchSize) : fetched;
      const sent = sendJson(ws, {
        type: 'sync_batch',
        ops: batch,
        hasMore: hasMore && round === maxReplayBatchesPerRound - 1,
      });
      if (!sent) break;

      for (const op of batch) {
        const key = `${op.originPeerId}\0${op.originEpoch}`;
        const existing = wmIndex.get(key);
        if (existing) {
          if (op.originSeq > existing.lastSeq) existing.lastSeq = op.originSeq;
        } else {
          const entry: SyncWatermarkEntry = {
            originPeerId: op.originPeerId,
            originEpoch: op.originEpoch,
            lastSeq: op.originSeq,
          };
          workingWatermarks.push(entry);
          wmIndex.set(key, entry);
        }
      }

      if (!hasMore) break;
    }
  }

  function hasAnyLiveConnectionForPeer(peerId: string): boolean {
    for (const peer of inboundPeers) {
      if (peer.peerId === peerId && peer.greeted && peer.ws.readyState === WS_OPEN_STATE) {
        return true;
      }
    }
    const outbound = outboundConnections.get(peerId);
    if (outbound && outbound.handshakeComplete && outbound.ws?.readyState === WS_OPEN_STATE) {
      return true;
    }
    return false;
  }

  function broadcastLiveOp(op: SyncOpRecord, excludeWs?: WebSocket): void {
    const sentPeerIds = new Set<string>();
    const frame = { type: 'live_op', op };

    for (const conn of outboundConnections.values()) {
      if (!conn.handshakeComplete || !conn.ws || conn.ws === excludeWs) continue;
      if (conn.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = conn.remotePeerId || conn.node.peerId || conn.node.id;
      if (peerId === op.originPeerId) continue;
      if (sentPeerIds.has(peerId)) continue;
      if (sendJson(conn.ws, frame)) {
        sentPeerIds.add(peerId);
      }
    }

    for (const peer of inboundPeers) {
      if (!peer.greeted || peer.ws === excludeWs) continue;
      if (peer.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = peer.peerId;
      if (peerId && (peerId === op.originPeerId || sentPeerIds.has(peerId))) continue;
      if (sendJson(peer.ws, frame) && peerId) {
        sentPeerIds.add(peerId);
      }
    }
  }

  /**
   * Relays newly applied `sync_batch` ops to other currently-online peers strictly as `sync_batch`
   * (preserving `isReplay: true` wakeup isolation — NEVER promoted to `live_op`).
   */
  function broadcastReplayBatch(ops: readonly SyncOpRecord[], excludeWs?: WebSocket): void {
    if (ops.length === 0) return;
    const sentPeerIds = new Set<string>();
    const sendToPeer = (targetPeerId: string, targetWs: WebSocket) => {
      if (sentPeerIds.has(targetPeerId)) return;
      const forwardOps = ops.filter((op) => op.originPeerId !== targetPeerId);
      if (forwardOps.length === 0) return;
      sentPeerIds.add(targetPeerId);
      for (let offset = 0; offset < forwardOps.length; offset += replayBatchSize) {
        const chunk = forwardOps.slice(offset, offset + replayBatchSize);
        sendJson(targetWs, {
          type: 'sync_batch',
          ops: chunk,
          hasMore: false,
        });
      }
    };

    for (const conn of outboundConnections.values()) {
      if (!conn.handshakeComplete || !conn.ws || conn.ws === excludeWs) continue;
      if (conn.ws.readyState !== WS_OPEN_STATE) continue;
      const peerId = conn.remotePeerId || conn.node.peerId || conn.node.id;
      sendToPeer(peerId, conn.ws);
    }

    for (const peer of inboundPeers) {
      if (!peer.greeted || !peer.peerId || peer.ws === excludeWs) continue;
      if (peer.ws.readyState !== WS_OPEN_STATE) continue;
      sendToPeer(peer.peerId, peer.ws);
    }
  }

  function rejectPendingRequestsForSocket(ws: WebSocket, reason: 'disconnected' | 'error'): void {
    for (const [reqId, pending] of [...pendingMemberRequests.entries()]) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      pendingMemberRequests.delete(reqId);
      pending.settle({
        nodeId: pending.peerId,
        nodeName: pending.nodeName,
        reachable: false,
        reason,
        error: reason === 'disconnected' ? 'Sync socket closed' : 'Sync socket error',
        members: [],
        unassignedTasks: [],
      });
    }
  }

  async function handleMembersRequestFrame(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    if (!requestId) return;
    const includeDone = msg.includeDone === true;
    try {
      const localSnapshot = await groupChatService.collectLocalMembersSnapshot({ includeDone });
      sendJson(ws, {
        type: 'members_response',
        requestId,
        peerId: syncService.getSelfPeerId(),
        nodeName: nodesService?.getSelfDisplayName?.() ?? syncService.getSelfPeerId(),
        members: localSnapshot.members,
        unassignedTasks: localSnapshot.unassignedTasks,
      });
    } catch (error) {
      sendJson(ws, {
        type: 'members_response',
        requestId,
        peerId: syncService.getSelfPeerId(),
        error: error instanceof Error ? error.message : 'Failed to collect local members',
        members: [],
        unassignedTasks: [],
      });
    }
  }

  function handleMembersResponseFrame(msg: Record<string, unknown>): void {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    if (!requestId) return;
    const pending = pendingMemberRequests.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingMemberRequests.delete(requestId);
    if (typeof msg.error === 'string' && msg.error.trim()) {
      pending.settle({
        nodeId: pending.peerId,
        nodeName: pending.nodeName,
        reachable: false,
        reason: 'error',
        error: msg.error.trim(),
        members: [],
        unassignedTasks: [],
      });
      return;
    }
    const nodeName = typeof msg.nodeName === 'string' && msg.nodeName.trim() ? msg.nodeName.trim() : pending.nodeName;
    const members = sanitizeRemoteMembers(msg.members, pending.peerId, nodeName);
    const unassignedTasks = sanitizeRemoteUnassignedTasks(msg.unassignedTasks, pending.peerId, nodeName);
    lastMembersSnapshotByPeer.set(pending.peerId, {
      nodeName,
      members,
      unassignedTasks,
      updatedAtMs: Date.now(),
    });
    pending.settle({
      nodeId: pending.peerId,
      nodeName,
      reachable: true,
      members,
      unassignedTasks,
    });
  }

  function handleIncomingSyncFrame(
    ws: WebSocket,
    raw: Record<string, unknown>,
    context: {
      onPeerIdentified: (peerId: string, capabilities: string[]) => void;
      getPeerId?: () => string | null;
      isInbound: boolean;
      remoteAddress?: string;
      onOutboundHandshakeComplete?: () => void;
    },
  ): void {
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (type === 'hello' || type === 'hello_ack') {
      const remotePeerId = typeof raw.peerId === 'string' && isValidPeerId(raw.peerId)
        ? raw.peerId.trim()
        : '';
      if (!remotePeerId || remotePeerId === syncService.getSelfPeerId()) {
        return;
      }
      const capabilities = Array.isArray(raw.capabilities)
        ? raw.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      context.onPeerIdentified(remotePeerId, capabilities);
      nodesService?.markNodeStatus?.(remotePeerId, 'online');
      applyRemoteNeighborList(remotePeerId, raw.onlineNeighborPeerIds);
      // Immediately inform other directly-connected peers that `remotePeerId` is now online via this node.
      broadcastPeerNeighbors(remotePeerId);

      // B32: Reconcile peer URL immediately when remote IP or advertised URLs changed.
      const remoteUrls = Array.isArray(raw.urls)
        ? raw.urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [];
      if (remoteUrls.length > 0 || context.remoteAddress) {
        void nodesService
          ?.reconcilePeerUrlsFromSync?.(remotePeerId, remoteUrls, {
            ...(context.remoteAddress ? { remoteAddress: context.remoteAddress } : {}),
          })
          .catch(() => undefined);
      }

      if (type === 'hello' && context.isInbound) {
        sendJson(ws, buildHelloFrame('hello_ack'));
      } else if (type === 'hello_ack' && !context.isInbound) {
        context.onOutboundHandshakeComplete?.();
      }

      const peerWatermarks = parseWatermarks(raw.watermarks);
      sendMissingOpsToPeer(ws, peerWatermarks, remotePeerId);
      syncService.blobStore.resetRetryState?.();
      syncService.triggerMissingBlobPull();
      return;
    }

    if (type === 'peer_neighbors' || type === 'status' || type === 'heartbeat') {
      const reporterPeerId = context.getPeerId?.()?.trim() || '';
      if (reporterPeerId && Array.isArray(raw.onlineNeighborPeerIds)) {
        applyRemoteNeighborList(reporterPeerId, raw.onlineNeighborPeerIds);
      }
      return;
    }

    if (type === 'blob_ready') {
      const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
      if (!isValidSha256(sha256)) return;
      const localBlob = syncService.repository.getBlob(sha256);
      if (localBlob && localBlob.status === 'missing') {
        syncService.blobStore.resetRetryState?.(sha256);
        syncService.triggerMissingBlobPull();
      }
      return;
    }

    if (type === 'sync_batch') {
      const rawOps = Array.isArray(raw.ops) ? raw.ops : [];
      const parsedOps: SyncOpRecord[] = [];
      for (const item of rawOps) {
        const op = parseSyncOp(item);
        if (op) parsedOps.push(op);
      }
      if (parsedOps.length > 0) {
        // Strict wakeup isolation wall: sync_batch ALWAYS sets isReplay: true (zero PTY wakeups!).
        const result = syncService.applySyncOps(parsedOps, { isReplay: true });
        if (result.appliedOps.length > 0) {
          // Relay catch-up batch to other currently-online peers strictly as `sync_batch` (isReplay: true).
          broadcastReplayBatch(result.appliedOps, ws);
        }
        // If sender hit per-round batch cap (`hasMore: true`), reply with latest watermarks to continue paging.
        if (raw.hasMore === true && result.appliedOps.length > 0) {
          sendJson(ws, {
            type: 'sync_pull',
            watermarks: syncService.getWatermarks(),
          });
        }
      }
      return;
    }

    if (type === 'sync_pull') {
      const peerWatermarks = parseWatermarks(raw.watermarks);
      sendMissingOpsToPeer(ws, peerWatermarks);
      return;
    }

    if (type === 'live_op') {
      const op = parseSyncOp(raw.op);
      if (!op) return;
      const result = syncService.applySyncOps([op], { isReplay: false });
      if (result.appliedOps.length > 0) {
        // Relay fresh live ops to other connected peers (idempotent on receivers).
        broadcastLiveOp(op, ws);
      }
      return;
    }

    if (type === 'members_request') {
      void handleMembersRequestFrame(ws, raw);
      return;
    }

    if (type === 'members_response') {
      handleMembersResponseFrame(raw);
    }
  }

  /** Accepts an inbound `/ws/group-sync` connection from a paired peer. */
  function handleSyncConnection(ws: WebSocket, remoteAddressOverride?: string): void {
    const entry: PeerSocketEntry = {
      ws,
      direction: 'inbound',
      peerId: null,
      capabilities: new Set(),
      greeted: false,
      connectedAt: Date.now(),
    };
    const remoteAddress = remoteAddressOverride?.trim() || extractSocketRemoteAddress(ws);
    inboundPeers.add(entry);
    const stopHeartbeat = typeof ws.ping === 'function' ? attachWebSocketHeartbeat(ws, 15_000) : null;

    ws.on('message', (data) => {
      try {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return;
        handleIncomingSyncFrame(ws, parsed, {
          isInbound: true,
          ...(remoteAddress ? { remoteAddress } : {}),
          getPeerId: () => entry.peerId,
          onPeerIdentified: (peerId, capabilities) => {
            entry.peerId = peerId;
            entry.greeted = true;
            entry.capabilities = new Set(capabilities);
          },
        });
      } catch {
        // Ignore malformed WS frame.
      }
    });

    const cleanup = () => {
      stopHeartbeat?.();
      inboundPeers.delete(entry);
      rejectPendingRequestsForSocket(ws, 'disconnected');
      if (entry.peerId && !hasAnyLiveConnectionForPeer(entry.peerId)) {
        lastMembersSnapshotByPeer.delete(entry.peerId);
        clearRemoteNeighborList(entry.peerId);
        nodesService?.markNodeStatus?.(entry.peerId, 'offline');
        broadcastPeerNeighbors();
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  function scheduleReconnect(conn: OutboundNodeConnection): void {
    if (conn.stopped || !started) return;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    conn.attempt += 1;
    const delay = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(1.5, Math.min(conn.attempt - 1, 8)));
    conn.state = 'reconnecting';
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      connectOutboundNode(conn);
    }, delay);
    conn.reconnectTimer.unref?.();
  }

  function connectOutboundNode(conn: OutboundNodeConnection): void {
    if (conn.stopped || !started) return;
    let wsUrl: string;
    try {
      wsUrl = buildRemoteGroupSyncWsUrl(conn.node.url);
    } catch (error) {
      conn.lastError = error instanceof Error ? error.message : 'Invalid node URL';
      conn.state = 'disconnected';
      return;
    }

    conn.state = 'connecting';
    conn.handshakeComplete = false;
    const ws = createSocket(wsUrl, {
      headers: { 'X-Node-Token': conn.node.token },
      rejectUnauthorized: !conn.node.insecureTls,
      handshakeTimeout: handshakeTimeoutMs,
    });
    conn.ws = ws;

    ws.on('open', () => {
      if (conn.stopped || conn.ws !== ws) {
        try {
          ws.close();
        } catch {
          ws.terminate?.();
        }
        return;
      }
      conn.attempt = 0;
      conn.lastError = null;
      conn.stopHeartbeat = typeof ws.ping === 'function' ? attachWebSocketHeartbeat(ws, 15_000) : null;
      sendJson(ws, buildHelloFrame('hello'));
    });

    ws.on('message', (data) => {
      if (conn.ws !== ws) return;
      try {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return;
        handleIncomingSyncFrame(ws, parsed, {
          isInbound: false,
          getPeerId: () => conn.remotePeerId || conn.node.peerId || conn.node.id,
          onPeerIdentified: (peerId, capabilities) => {
            conn.remotePeerId = peerId;
            conn.handshakeComplete = true;
            conn.state = 'connected';
            conn.capabilities = new Set(capabilities);
          },
          onOutboundHandshakeComplete: () => {
            // B32: Force reciprocal peer handshake on outbound WS (re)connect so our latest LAN URLs reach the peer immediately.
            void nodesService?.triggerPeerHandshake?.(conn.node, { force: true }).catch(() => undefined);
          },
        });
      } catch {
        // Ignore malformed WS frame.
      }
    });

    const handleDisconnect = (errMsg?: string) => {
      if (conn.ws !== ws) return;
      conn.stopHeartbeat?.();
      conn.stopHeartbeat = null;
      conn.ws = null;
      conn.handshakeComplete = false;
      if (errMsg) conn.lastError = errMsg;
      rejectPendingRequestsForSocket(ws, 'disconnected');
      const peerId = conn.remotePeerId || conn.node.peerId || conn.node.id;
      if (peerId && !hasAnyLiveConnectionForPeer(peerId)) {
        lastMembersSnapshotByPeer.delete(peerId);
        clearRemoteNeighborList(peerId);
        nodesService?.markNodeStatus?.(peerId, 'offline');
        broadcastPeerNeighbors();
      }
      if (!conn.stopped) {
        scheduleReconnect(conn);
      } else {
        conn.state = 'disconnected';
      }
    };

    ws.on('close', () => handleDisconnect());
    ws.on('error', (error) => handleDisconnect(error instanceof Error ? error.message : 'Connection error'));
  }

  function reconcileOutboundNodes(nodes: StoredRemoteNode[]): void {
    const desiredByPeerId = new Map<string, StoredRemoteNode>();
    for (const node of nodes) {
      const peerId = node.peerId || node.id;
      if (!peerId || peerId === syncService.getSelfPeerId()) continue;
      desiredByPeerId.set(peerId, node);
    }

    // Stop connections for unpaired peers.
    const unpairedPeerIds: string[] = [];
    for (const [peerId, conn] of [...outboundConnections.entries()]) {
      if (!desiredByPeerId.has(peerId)) {
        conn.stopped = true;
        if (conn.reconnectTimer) {
          clearTimeout(conn.reconnectTimer);
          conn.reconnectTimer = null;
        }
        conn.stopHeartbeat?.();
        conn.stopHeartbeat = null;
        try {
          conn.ws?.close(1000, 'Node unpaired');
        } catch {
          conn.ws?.terminate?.();
        }
        conn.ws = null;
        outboundConnections.delete(peerId);
        lastMembersSnapshotByPeer.delete(peerId);
        unpairedPeerIds.push(peerId);
      }
    }
    // P1-6: Explicitly clear 2-hop neighbor state & notify remaining direct peers whenever an outbound peer is unpaired
    // (because clearing `conn.ws = null` above causes `handleDisconnect` to early-return).
    if (unpairedPeerIds.length > 0) {
      for (const peerId of unpairedPeerIds) {
        if (!hasAnyLiveConnectionForPeer(peerId)) {
          clearRemoteNeighborList(peerId);
          nodesService?.markNodeStatus?.(peerId, 'offline');
          groupChatService.broadcastNodesUpdated?.({ nodeId: peerId, status: 'offline' });
        }
      }
      broadcastPeerNeighbors();
    }

    // Start or update connections for paired peers.
    for (const [peerId, node] of desiredByPeerId.entries()) {
      const existing = outboundConnections.get(peerId);
      if (existing) {
        const changed = existing.node.url !== node.url || existing.node.token !== node.token || existing.node.insecureTls !== node.insecureTls;
        existing.node = node;
        if (changed) {
          try {
            existing.ws?.close(1000, 'Node config updated');
          } catch {
            existing.ws?.terminate?.();
          }
        }
        continue;
      }
      const conn: OutboundNodeConnection = {
        node,
        ws: null,
        stopHeartbeat: null,
        state: 'disconnected',
        handshakeComplete: false,
        remotePeerId: peerId,
        capabilities: new Set(),
        attempt: 0,
        reconnectTimer: null,
        lastError: null,
        stopped: false,
      };
      outboundConnections.set(peerId, conn);
      if (started) {
        connectOutboundNode(conn);
      }
    }
  }

  function nudgeOutboundReconnect(peerId: string): void {
    const conn = outboundConnections.get(peerId);
    if (!conn || conn.stopped || !started) return;
    if (conn.handshakeComplete && conn.ws?.readyState === WS_OPEN_STATE) return;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    conn.attempt = 0;
    connectOutboundNode(conn);
  }

  function findSocketForPeer(peerId: string): WebSocket | null {
    const outbound = outboundConnections.get(peerId);
    if (outbound?.handshakeComplete && outbound.ws?.readyState === WS_OPEN_STATE) {
      return outbound.ws;
    }
    for (const peer of inboundPeers) {
      if (peer.peerId === peerId && peer.greeted && peer.ws.readyState === WS_OPEN_STATE) {
        return peer.ws;
      }
    }
    return null;
  }

  /** Real-time RPC to query live PTY states (`alive`/`busy`/`ptyState`) from connected peers. */
  async function queryRemoteMembers(options: {
    includeDone?: boolean;
    timeoutMs?: number;
  } = {}): Promise<RemoteNodeMembersQueryOutcome[]> {
    const storedNodes = nodesService?.listStoredRemoteNodes?.() ?? [];
    const targets: Array<{ peerId: string; nodeName: string }> = [];
    const seenPeerIds = new Set<string>();
    for (const node of storedNodes) {
      const peerId = node.peerId || node.id;
      if (!peerId || seenPeerIds.has(peerId)) continue;
      seenPeerIds.add(peerId);
      targets.push({
        peerId,
        nodeName: deriveNodeDisplayName(node.name, node.url, node.remoteHostname),
      });
    }
    for (const peer of inboundPeers) {
      if (peer.peerId && peer.greeted && peer.ws.readyState === WS_OPEN_STATE && !seenPeerIds.has(peer.peerId)) {
        seenPeerIds.add(peer.peerId);
        targets.push({
          peerId: peer.peerId,
          nodeName: peer.displayName?.trim() || peer.peerId,
        });
      }
    }
    if (targets.length === 0) return [];
    const timeoutMs = Math.max(200, Math.min(options.timeoutMs ?? defaultMembersRpcTimeoutMs, MAX_MEMBERS_RPC_TIMEOUT_MS));

    return Promise.all(
      targets.map(
        ({ peerId, nodeName }) =>
          new Promise<RemoteNodeMembersQueryOutcome>((resolve) => {
            const ws = findSocketForPeer(peerId);
            if (!ws) {
              resolve({
                nodeId: peerId,
                nodeName,
                reachable: false,
                reason: 'disconnected',
                error: 'Peer is offline',
                members: [],
                unassignedTasks: [],
              });
              return;
            }
            const requestId = crypto.randomUUID();
            const timer = setTimeout(() => {
              pendingMemberRequests.delete(requestId);
              const socketStillAlive = findSocketForPeer(peerId) !== null;
              if (!socketStillAlive) {
                lastMembersSnapshotByPeer.delete(peerId);
                resolve({
                  nodeId: peerId,
                  nodeName,
                  reachable: false,
                  reason: 'disconnected',
                  error: 'Peer disconnected before members_response',
                  members: [],
                  unassignedTasks: [],
                });
                return;
              }
              const cached = lastMembersSnapshotByPeer.get(peerId);
              if (cached && Date.now() - cached.updatedAtMs <= LAST_MEMBERS_CACHE_TTL_MS) {
                resolve({
                  nodeId: peerId,
                  nodeName: cached.nodeName || nodeName,
                  reachable: true,
                  reason: 'timeout',
                  error: `Members query timed out (${timeoutMs}ms); serving cached snapshot`,
                  members: cached.members,
                  unassignedTasks: cached.unassignedTasks,
                });
                return;
              }
              resolve({
                nodeId: peerId,
                nodeName,
                reachable: false,
                reason: 'timeout',
                error: `Members query timed out (${timeoutMs}ms)`,
                members: [],
                unassignedTasks: [],
              });
            }, timeoutMs);
            timer.unref?.();
            pendingMemberRequests.set(requestId, {
              ws,
              peerId,
              nodeName,
              timer,
              settle: resolve,
            });
            const sent = sendJson(ws, {
              type: 'members_request',
              requestId,
              includeDone: Boolean(options.includeDone),
            });
            if (!sent) {
              clearTimeout(timer);
              pendingMemberRequests.delete(requestId);
              resolve({
                nodeId: peerId,
                nodeName,
                reachable: false,
                reason: 'disconnected',
                error: 'Failed to send members_request',
                members: [],
                unassignedTasks: [],
              });
            }
          }),
      ),
    );
  }

  function getStatusSnapshots(): GroupSyncStatusSnapshot[] {
    const results: GroupSyncStatusSnapshot[] = [];
    for (const conn of outboundConnections.values()) {
      const peerId = conn.remotePeerId || conn.node.peerId || conn.node.id;
      results.push({
        nodeId: peerId,
        peerId,
        displayName: deriveNodeDisplayName(conn.node.name, conn.node.url, conn.node.remoteHostname),
        url: conn.node.url,
        state: conn.state,
        lastError: conn.lastError,
      });
    }
    return results;
  }

  function start(): void {
    if (started) return;
    started = true;
    syncService.blobStore.configurePeerSource?.({
      getSelfPeerId: () => syncService.getSelfPeerId(),
      getOnlinePeers: () =>
        (nodesService?.listStoredRemoteNodes?.() ?? [])
          .filter((node) => {
            const pid = node.peerId || node.id;
            return Boolean(pid && (hasAnyLiveConnectionForPeer(pid) || nodesService?.isPeerOnline?.(pid)));
          })
          .map((node) => ({
            peerId: node.peerId || node.id,
            url: node.url,
            token: node.token,
            insecureTls: node.insecureTls,
          })),
    });
    unsubscribeBlobReady = syncService.blobStore.onBlobReady?.((blob) => {
      broadcastBlobReady(blob.sha256, blob.mimeType);
    }) ?? null;
    unsubscribeLocalOp = syncService.onLocalOpEmitted((op) => {
      broadcastLiveOp(op);
    });
    if (nodesService) {
      reconcileOutboundNodes(nodesService.listStoredRemoteNodes());
      if (typeof nodesService.onNodesChanged === 'function') {
        unsubscribeNodesChanged = nodesService.onNodesChanged((nodes) => {
          reconcileOutboundNodes(nodes);
        });
      }
      if (typeof nodesService.onNodeStatusChanged === 'function') {
        unsubscribeNodeStatusChanged = nodesService.onNodeStatusChanged((event) => {
          if (event.status === 'offline') {
            clearRemoteNeighborList(event.peerId || event.nodeId);
          }
          broadcastPeerNeighbors();
        });
      }
    }
  }

  function stop(): void {
    started = false;
    unsubscribeBlobReady?.();
    unsubscribeBlobReady = null;
    syncService.blobStore.stop?.();
    unsubscribeLocalOp?.();
    unsubscribeLocalOp = null;
    unsubscribeNodesChanged?.();
    unsubscribeNodesChanged = null;
    unsubscribeNodeStatusChanged?.();
    unsubscribeNodeStatusChanged = null;
    for (const conn of outboundConnections.values()) {
      conn.stopped = true;
      if (conn.reconnectTimer) {
        clearTimeout(conn.reconnectTimer);
        conn.reconnectTimer = null;
      }
      conn.stopHeartbeat?.();
      conn.stopHeartbeat = null;
      try {
        conn.ws?.close(1000, 'Shutdown');
      } catch {
        conn.ws?.terminate?.();
      }
      conn.ws = null;
    }
    outboundConnections.clear();
    for (const peer of [...inboundPeers]) {
      try {
        peer.ws.close(1000, 'Shutdown');
      } catch {
        peer.ws.terminate?.();
      }
    }
    inboundPeers.clear();
    for (const pending of pendingMemberRequests.values()) {
      clearTimeout(pending.timer);
    }
    pendingMemberRequests.clear();
    lastMembersSnapshotByPeer.clear();
    reportedNeighborsByPeer.clear();
  }

  return {
    start,
    stop,
    handleSyncConnection,
    nudgeOutboundReconnect,
    queryRemoteMembers,
    getStatusSnapshots,
    hasAnyLiveConnectionForPeer,
    isPeerReachable,
    broadcastPeerNeighbors,
    broadcastLiveOp,
  };
}

export type GroupChatSyncManager = ReturnType<typeof createGroupChatSyncManager>;
