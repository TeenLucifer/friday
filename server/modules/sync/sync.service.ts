import {
  createHlcClock,
  parseHlc,
  type HlcClock,
  type SyncChangesResponse,
  type SyncDeltaEvent,
  type SyncDomain,
  type SyncOpRecord,
  type SyncOpType,
  type SyncWatermarkEntry,
} from '@shared/sync-contract.js';
import {
  createSyncBlobStore,
  type BlobFetchPeer,
  type SyncBlobStore,
} from '@/modules/sync/sync.blobs.js';
import {
  createSyncRepository,
  type ApplySyncOpsResult,
  type SyncRepository,
} from '@/modules/sync/sync.db.js';

const DEFAULT_LIVE_WAKEUP_FRESHNESS_MS = 5 * 60 * 1000;

export type SyncServiceOptions = {
  getSelfPeerId: () => string;
  getSelfDisplayName?: () => string;
  getSelfPlatform?: () => string;
  getOnlinePeers?: () => BlobFetchPeer[];
  repository?: SyncRepository;
  blobStore?: SyncBlobStore;
  nowMs?: () => number;
  liveWakeupFreshnessMs?: number;
};

/**
 * Core Local-First Sync Service owning:
 * - Per-DB permanent `instanceEpoch` and pure-TS HLC clock
 * - Single atomic `applySyncOps(ops, { isReplay })` entry point
 * - `emitLocalOp` for all local entity mutations
 * - Strict wakeup isolation wall (ONLY fresh `!isReplay` live ops fire `onLiveOpsApplied`)
 * - Unpair cleanup + watermark reset
 * - Background SHA-256 blob pull & `sync_delta` emission
 */
export function createSyncService(options: SyncServiceOptions) {
  const repository = options.repository ?? createSyncRepository();
  const blobStore = options.blobStore ?? createSyncBlobStore({ repository });
  const nowMs = options.nowMs ?? (() => Date.now());
  const liveWakeupFreshnessMs = options.liveWakeupFreshnessMs ?? DEFAULT_LIVE_WAKEUP_FRESHNESS_MS;

  let cachedEpoch: string | null = null;
  let clock: HlcClock | null = null;
  let localOriginSeqCache: number | null = null;

  const deltaListeners = new Set<(event: SyncDeltaEvent) => void>();
  const localOpListeners = new Set<(op: SyncOpRecord) => void>();
  const liveOpsListeners = new Set<(ops: SyncOpRecord[]) => void>();
  const opsAppliedListeners = new Set<(ops: SyncOpRecord[], meta: { isReplay: boolean }) => void>();
  const missingBlobRequesters = new Set<
    (sha256s: string[], requestOptions?: { force?: boolean }) => boolean | void
  >();

  function getSelfPeerId(): string {
    return options.getSelfPeerId().trim();
  }

  function getInstanceEpoch(): string {
    if (!cachedEpoch) {
      cachedEpoch = repository.getOrCreateInstanceEpoch();
    }
    return cachedEpoch;
  }

  function getClock(): HlcClock {
    if (!clock) {
      clock = createHlcClock(getSelfPeerId(), {
        nowMs,
        initialHlc: repository.getMaxHlc() ?? undefined,
      });
    }
    return clock;
  }

  function nextLocalOriginSeq(): number {
    const peerId = getSelfPeerId();
    const epoch = getInstanceEpoch();
    const dbMax = repository.getMaxOriginSeq(peerId, epoch);
    const next = Math.max(localOriginSeqCache ?? 0, dbMax) + 1;
    localOriginSeqCache = next;
    return next;
  }

  function emitDelta(event: SyncDeltaEvent): void {
    for (const listener of [...deltaListeners]) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[WARN] Sync delta listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  function emitLocalOpBroadcast(op: SyncOpRecord): void {
    for (const listener of [...localOpListeners]) {
      try {
        listener(op);
      } catch (error) {
        console.warn('[WARN] Local sync op listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  function emitLiveOpsApplied(ops: SyncOpRecord[]): void {
    if (ops.length === 0) return;
    for (const listener of [...liveOpsListeners]) {
      try {
        listener(ops);
      } catch (error) {
        console.warn('[WARN] Live sync ops listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  function emitOpsApplied(ops: SyncOpRecord[], meta: { isReplay: boolean }): void {
    if (ops.length === 0) return;
    for (const listener of [...opsAppliedListeners]) {
      try {
        listener(ops, meta);
      } catch (error) {
        console.warn('[WARN] Sync ops applied listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  function isOpWithinFreshnessWindow(op: SyncOpRecord): boolean {
    const parsed = parseHlc(op.hlc);
    if (!parsed) return false;
    const delta = Math.abs(nowMs() - parsed.wallMs);
    return delta <= liveWakeupFreshnessMs;
  }

  function recordBlobReadyAndEmit(sha256: string): { localChangeSeq: number; changedChannels: string[] } {
    const recorded = repository.recordBlobReady(sha256);
    emitDelta({
      type: 'sync_delta',
      localChangeSeq: recorded.localChangeSeq,
      domains: ['blob', 'message'],
      changedChannels: recorded.changedChannels,
    });
    return recorded;
  }

  function receivePushedBlob(
    sha256: string,
    buffer: Buffer,
    mimeType?: string,
  ): {
    blob: ReturnType<SyncBlobStore['ingestPushedBlob']>['blob'];
    alreadyReady: boolean;
    localChangeSeq: number;
    changedChannels: string[];
  } {
    const ingested = blobStore.ingestPushedBlob(sha256, buffer, mimeType, {
      skipPrimaryCallback: true,
    });
    if (ingested.alreadyReady) {
      return {
        blob: ingested.blob,
        alreadyReady: true,
        localChangeSeq: repository.getLocalChangeSeq(),
        changedChannels: [],
      };
    }
    const recorded = recordBlobReadyAndEmit(ingested.blob.sha256);
    return {
      blob: ingested.blob,
      alreadyReady: false,
      localChangeSeq: recorded.localChangeSeq,
      changedChannels: recorded.changedChannels,
    };
  }

  function requestMissingBlobsFromConnectedPeers(
    explicitSha256s?: readonly string[],
    requestOptions?: { force?: boolean },
  ): boolean {
    if (missingBlobRequesters.size === 0) return false;
    // Pass empty array when no explicit list is given so the WS sync manager can paginate through ALL
    // missing/empty-shell rows in batches (skipping cooldown-deferred/unsourced entries without head-of-line blocking).
    const hashes = explicitSha256s && explicitSha256s.length > 0
      ? [...new Set(explicitSha256s.map((h) => h.trim().toLowerCase()).filter(Boolean))]
      : [];
    let sent = false;
    for (const requester of [...missingBlobRequesters]) {
      try {
        if (requester(hashes, requestOptions) === true) {
          sent = true;
        }
      } catch {
        // Non-fatal WS blob_request error.
      }
    }
    return sent;
  }

  function triggerMissingBlobPull(explicitSha256s?: readonly string[]): void {
    // Always ask connected `/ws/group-sync` peers to push missing blobs (covers outbound-only NAT peers
    // where this node cannot make a reverse HTTP GET back to the sender!).
    requestMissingBlobsFromConnectedPeers(explicitSha256s);

    const peers = options.getOnlinePeers?.() ?? [];
    if (peers.length === 0) return;
    void blobStore
      .pullMissingBlobs(peers, (blob) => {
        recordBlobReadyAndEmit(blob.sha256);
      })
      .catch(() => undefined);
  }

  /**
   * Single atomic entry point for applying ops from ANY source:
   * local writes, cross-node proxy receipts, `live_op`, and `sync_batch`.
   */
  function applySyncOps(
    ops: readonly SyncOpRecord[],
    applyOptions: { isReplay: boolean },
  ): ApplySyncOpsResult {
    const hlcClock = getClock();
    for (const op of ops) {
      if (op?.hlc) {
        hlcClock.receive(op.hlc);
      }
    }

    const result = repository.applySyncOpsTransaction(ops, {
      isReplay: applyOptions.isReplay,
    });

    if (result.changedDomains.length > 0) {
      emitDelta({
        type: 'sync_delta',
        localChangeSeq: result.localChangeSeq,
        domains: result.changedDomains,
        changedChannels: result.changedChannels,
      });
    }

    if (result.missingBlobs.length > 0) {
      triggerMissingBlobPull(result.missingBlobs.map((b) => b.sha256));
    }

    // Data-consistency hooks run for BOTH live_op AND sync_batch (never PTY wakeups!).
    if (result.effectiveOps.length > 0) {
      emitOpsApplied(result.effectiveOps, { isReplay: applyOptions.isReplay });
    }

    // Wakeup isolation wall: ONLY fresh non-replay live ops can fire live handlers!
    if (!applyOptions.isReplay && result.effectiveOps.length > 0) {
      const freshLiveOps = result.effectiveOps.filter(isOpWithinFreshnessWindow);
      if (freshLiveOps.length > 0) {
        emitLiveOpsApplied(freshLiveOps);
      }
    }

    return result;
  }

  /**
   * Emits a brand-new local SyncOp, persists it atomically via `applySyncOps({ isReplay: false })`,
   * broadcasts it to live `/ws/group-sync` peers, and returns the exact `SyncOpRecord` (for embedding
   * in HTTP write responses so cross-node callers achieve 0ms local visibility).
   */
  function emitLocalOp(input: {
    domain: SyncDomain;
    entityKey: string;
    opType: SyncOpType;
    payload: Record<string, unknown>;
    suppressLiveWakeup?: boolean;
  }): { op: SyncOpRecord; applyResult: ApplySyncOpsResult } {
    const originPeerId = getSelfPeerId();
    const originEpoch = getInstanceEpoch();
    const originSeq = nextLocalOriginSeq();
    const hlc = getClock().tick();

    const op: SyncOpRecord = {
      originPeerId,
      originEpoch,
      originSeq,
      hlc,
      domain: input.domain,
      entityKey: input.entityKey,
      opType: input.opType,
      payload: input.payload,
    };

    const applyResult = applySyncOps([op], {
      isReplay: Boolean(input.suppressLiveWakeup),
    });
    const storedOp: SyncOpRecord = applyResult.appliedOps[0] ?? op;
    emitLocalOpBroadcast(storedOp);
    return { op: storedOp, applyResult };
  }

  /** Publishes or updates this node's own `replicated_nodes` entry (`displayName`, `platform`). */
  function publishSelfNodeMetadata(override?: { displayName?: string; platform?: string }): SyncOpRecord | null {
    const selfPeerId = getSelfPeerId();
    const displayName = override?.displayName?.trim() || options.getSelfDisplayName?.() || selfPeerId;
    const platform = override?.platform?.trim() || options.getSelfPlatform?.() || process.platform;
    const existing = repository.getReplicatedNode(selfPeerId);
    if (existing && existing.displayName === displayName && existing.platform === platform) {
      return null;
    }
    const rev = repository.getNextNodeRev(selfPeerId);
    return emitLocalOp({
      domain: 'node',
      entityKey: selfPeerId,
      opType: 'upsert',
      payload: {
        peerId: selfPeerId,
        displayName,
        platform,
        rev,
      },
      suppressLiveWakeup: true,
    }).op;
  }

  function purgeUnpairedPeer(peerId: string): { localChangeSeq: number; purgedPeerId: string } {
    const result = repository.purgeUnpairedPeer(peerId);
    if (result.purgedPeerId) {
      emitDelta({
        type: 'sync_delta',
        localChangeSeq: result.localChangeSeq,
        domains: ['node', 'agent', 'task', 'subtask', 'task_member', 'channel', 'message', 'read_cursor'],
        changedChannels: [],
      });
    }
    return result;
  }

  function getWatermarks(): SyncWatermarkEntry[] {
    return repository.getWatermarks();
  }

  function getOpsMissingForPeer(
    peerWatermarks: readonly SyncWatermarkEntry[],
    queryOptions?: { limit?: number; excludeOriginPeerId?: string },
  ): SyncOpRecord[] {
    return repository.getOpsMissingForPeer(peerWatermarks, queryOptions);
  }

  function getChangesSince(sinceSeq: number, queryOptions?: { limit?: number }): SyncChangesResponse {
    return repository.getChangesSince(sinceSeq, queryOptions);
  }

  function onSyncDelta(listener: (event: SyncDeltaEvent) => void): () => void {
    deltaListeners.add(listener);
    return () => {
      deltaListeners.delete(listener);
    };
  }

  function onLocalOpEmitted(listener: (op: SyncOpRecord) => void): () => void {
    localOpListeners.add(listener);
    return () => {
      localOpListeners.delete(listener);
    };
  }

  function onLiveOpsApplied(listener: (ops: SyncOpRecord[]) => void): () => void {
    liveOpsListeners.add(listener);
    return () => {
      liveOpsListeners.delete(listener);
    };
  }

  function onOpsApplied(listener: (ops: SyncOpRecord[], meta: { isReplay: boolean }) => void): () => void {
    opsAppliedListeners.add(listener);
    return () => {
      opsAppliedListeners.delete(listener);
    };
  }

  function onMissingBlobRequest(
    requester: (sha256s: string[], requestOptions?: { force?: boolean }) => boolean | void,
  ): () => void {
    missingBlobRequesters.add(requester);
    return () => {
      missingBlobRequesters.delete(requester);
    };
  }

  return {
    repository,
    blobStore,
    getSelfPeerId,
    getInstanceEpoch,
    getLocalChangeSeq: () => repository.getLocalChangeSeq(),
    tickHlc: () => getClock().tick(),
    applySyncOps,
    emitLocalOp,
    publishSelfNodeMetadata,
    purgeUnpairedPeer,
    recordBlobReadyAndEmit,
    receivePushedBlob,
    requestMissingBlobsFromConnectedPeers,
    triggerMissingBlobPull,
    getWatermarks,
    getOpsMissingForPeer,
    getChangesSince,
    onSyncDelta,
    onLocalOpEmitted,
    onLiveOpsApplied,
    onOpsApplied,
    onMissingBlobRequest,
  };
}

export type SyncService = ReturnType<typeof createSyncService>;
