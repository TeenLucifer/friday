/**
 * FRIDAY v3.0.0 Local-First & Relay Sync cross-end contract.
 *
 * Pure dependency-free TypeScript so both Node (`server/`) and browser bundles (`src/`)
 * can import it via `@shared/sync-contract` without pulling in `node:*` built-ins.
 */

export const USER_GLOBAL_ID = 'user:global';
export const OWNER_NODE_OFFLINE_CODE = 'OWNER_NODE_OFFLINE';
export const CHANNEL_READ_ONLY_OVERSIGHT_CODE = 'CHANNEL_READ_ONLY_OVERSIGHT';

/** Fixed RFC 4122 namespace UUID used to deterministically migrate legacy 3-part project channels. */
export const FRIDAY_PROJECT_CHANNEL_NAMESPACE = '6f4c1a80-3f7e-4b3a-9c5b-0a8d7e6f5c4b';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Canonical Participant & Channel Addressing (Zero `local` perspective)
// ---------------------------------------------------------------------------

export function buildCanonicalAgentKey(peerId: string, agentId: string): string {
  const cleanPeer = peerId.trim();
  const cleanAgent = agentId.trim();
  if (!cleanPeer || !cleanAgent) {
    throw new Error('Both peerId and agentId are required to build a canonical agent key');
  }
  return `agent:${cleanPeer}:${cleanAgent}`;
}

export function parseCanonicalAgentKey(key: string): { peerId: string; agentId: string } | null {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (!trimmed.startsWith('agent:')) return null;
  const rest = trimmed.slice('agent:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const peerId = rest.slice(0, sep).trim();
  const agentId = rest.slice(sep + 1).trim();
  if (!peerId || !agentId || agentId.includes(':')) return null;
  return { peerId, agentId };
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Builds the perspective-free symmetric canonical DM channel ID:
 * `dm:<min(keyA, keyB)>__<max(keyA, keyB)>`.
 */
export function buildCanonicalDmChannelId(keyA: string, keyB: string): string {
  const a = keyA.trim();
  const b = keyB.trim();
  if (!a || !b) {
    throw new Error('Both DM participant keys are required');
  }
  if (a === b) {
    throw new Error('Cannot start a DM channel with the same participant');
  }
  const [first, second] = [a, b].sort(compareCodePoints);
  return `dm:${first}__${second}`;
}

export function parseCanonicalDmChannelId(channelId: string): [string, string] | null {
  if (typeof channelId !== 'string' || !channelId.startsWith('dm:')) return null;
  const body = channelId.slice(3);
  const sep = body.indexOf('__');
  if (sep <= 0 || sep + 2 >= body.length) return null;
  const first = body.slice(0, sep).trim();
  const second = body.slice(sep + 2).trim();
  if (!first || !second || first === second) return null;
  return [first, second];
}

export function isGlobalProjectChannelId(channelId: string | null | undefined): boolean {
  if (typeof channelId !== 'string') return false;
  const trimmed = channelId.trim();
  if (!trimmed.startsWith('project:')) return false;
  const body = trimmed.slice('project:'.length);
  return UUID_PATTERN.test(body);
}

// ---------------------------------------------------------------------------
// Pure-TS RFC 4122 UUIDv5 (SHA-1) for deterministic offline-safe migration
// ---------------------------------------------------------------------------

function sha1Bytes(input: Uint8Array): Uint8Array {
  const ml = input.length * 8;
  const paddedLen = (((input.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[input.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(ml / 0x100000000), false);
  view.setUint32(paddedLen - 4, ml >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getInt32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (n << 1) | (n >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setInt32(0, h0, false);
  outView.setInt32(4, h1, false);
  outView.setInt32(8, h2, false);
  outView.setInt32(12, h3, false);
  outView.setInt32(16, h4, false);
  return out;
}

function parseUuidBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/i.test(hex)) {
    throw new Error(`Invalid UUID: "${uuid}"`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

/** Deterministic RFC 4122 UUIDv5 (`SHA-1(namespace || utf8(name))`). */
export function uuidv5(namespaceUuid: string, name: string): string {
  const nsBytes = parseUuidBytes(namespaceUuid);
  const nameBytes = new TextEncoder().encode(name);
  const combined = new Uint8Array(nsBytes.length + nameBytes.length);
  combined.set(nsBytes, 0);
  combined.set(nameBytes, nsBytes.length);
  const hash = sha1Bytes(combined).slice(0, 16);
  // Set version 5 (0101) and RFC 4122 variant (10xx).
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return formatUuidBytes(hash);
}

/**
 * Computes the deterministic migrated `project:<uuidv5>` ID for a legacy 3-part
 * `project:<nodeId>:<taskId>` channel so offline machines upgrading independently
 * arrive at 100% identical channel IDs.
 */
export function computeDeterministicProjectChannelId(ownerPeerId: string, taskId: string): string {
  const cleanPeer = ownerPeerId.trim();
  const cleanTask = taskId.trim();
  if (!cleanPeer || !cleanTask) {
    throw new Error('ownerPeerId and taskId are required to compute deterministic project channel ID');
  }
  return `project:${uuidv5(FRIDAY_PROJECT_CHANNEL_NAMESPACE, `${cleanPeer}:${cleanTask}`)}`;
}

// ---------------------------------------------------------------------------
// Pure-TS Hybrid Logical Clock (HLC) & Deterministic Message `sort_key`
// Format: `<wallMs13>_<counter4>_<originPeerId>`
// ---------------------------------------------------------------------------

export type ParsedHlc = {
  wallMs: number;
  counter: number;
  peerId: string;
};

const HLC_PATTERN = /^(\d{13})_(\d{4})_(.+)$/;
const MAX_HLC_COUNTER = 9999;

export function formatHlc(wallMs: number, counter: number, peerId: string): string {
  const safeWall = Math.max(0, Math.floor(Number.isFinite(wallMs) ? wallMs : 0));
  const safeCounter = Math.max(0, Math.min(MAX_HLC_COUNTER, Math.floor(Number.isFinite(counter) ? counter : 0)));
  return `${String(safeWall).padStart(13, '0')}_${String(safeCounter).padStart(4, '0')}_${peerId.trim()}`;
}

export function parseHlc(hlc: string): ParsedHlc | null {
  if (typeof hlc !== 'string') return null;
  const match = HLC_PATTERN.exec(hlc.trim());
  if (!match) return null;
  return {
    wallMs: Number.parseInt(match[1], 10),
    counter: Number.parseInt(match[2], 10),
    peerId: match[3],
  };
}

/** Strict lexicographical comparator for HLC strings (also valid for `sort_key`). */
export function compareHlc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type HlcClock = {
  tick(): string;
  receive(remoteHlc: string): string;
  current(): string;
};

/** ~30-line pure-TS HLC clock guaranteeing causal monotonicity even under +/-60s clock skew. */
export function createHlcClock(
  peerId: string,
  options: { nowMs?: () => number; initialHlc?: string } = {},
): HlcClock {
  const cleanPeerId = peerId.trim();
  const nowMs = options.nowMs ?? (() => Date.now());
  const parsedInit = options.initialHlc ? parseHlc(options.initialHlc) : null;
  let wallMs = parsedInit ? parsedInit.wallMs : 0;
  let counter = parsedInit ? parsedInit.counter : 0;

  return {
    tick(): string {
      const now = nowMs();
      if (now > wallMs) {
        wallMs = now;
        counter = 0;
      } else if (counter >= MAX_HLC_COUNTER) {
        wallMs += 1;
        counter = 0;
      } else {
        counter += 1;
      }
      return formatHlc(wallMs, counter, cleanPeerId);
    },
    receive(remoteHlc: string): string {
      const remote = parseHlc(remoteHlc);
      const now = nowMs();
      if (!remote) {
        if (now > wallMs) {
          wallMs = now;
          counter = 0;
        }
        return formatHlc(wallMs, counter, cleanPeerId);
      }
      const nextWall = Math.max(now, wallMs, remote.wallMs);
      if (nextWall === wallMs && nextWall === remote.wallMs) {
        counter = Math.max(counter, remote.counter) + 1;
      } else if (nextWall === wallMs) {
        counter += 1;
      } else if (nextWall === remote.wallMs) {
        counter = remote.counter + 1;
      } else {
        counter = 0;
      }
      if (counter > MAX_HLC_COUNTER) {
        wallMs = nextWall + 1;
        counter = 0;
      } else {
        wallMs = nextWall;
      }
      return formatHlc(wallMs, counter, cleanPeerId);
    },
    current(): string {
      return formatHlc(wallMs, counter, cleanPeerId);
    },
  };
}

/** Deterministic global sort key for v3.0.0 synced messages: `<hlc>:<originEpoch>:<originSeq10>`. */
export function buildMessageSortKey(hlc: string, originEpoch: string, originSeq: number): string {
  const seqStr = String(Math.max(0, Math.floor(originSeq))).padStart(10, '0');
  return `${hlc}:${originEpoch}:${seqStr}`;
}

/**
 * Deterministic sort key for migrated legacy v2.10 messages:
 * `<created_at_ms13>_0000_legacy:<msg_uid>`.
 * Never includes local autoincrement `id` or random `epoch`, so every node upgrading
 * independently computes the exact same `sort_key` for every historical message.
 */
export function buildLegacyMessageSortKey(createdAt: string | number, msgUid: string): string {
  let ms = 0;
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) {
    ms = Math.max(0, Math.floor(createdAt));
  } else if (typeof createdAt === 'string' && createdAt.trim()) {
    const raw = createdAt.trim();
    const normalized = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed) && parsed > 0) {
      ms = Math.floor(parsed);
    }
  }
  return `${String(ms).padStart(13, '0')}_0000_legacy:${msgUid.trim()}`;
}

// ---------------------------------------------------------------------------
// Shared Sync Protocol & Mirror Entity Types (consumed by Phase 1 & Phase 2)
// ---------------------------------------------------------------------------

export type SyncDomain =
  | 'node'
  | 'agent'
  | 'task'
  | 'subtask'
  | 'task_member'
  | 'channel'
  | 'message'
  | 'read_cursor'
  | 'blob';

export type SyncOpType = 'upsert' | 'delete' | 'append' | 'merge';

export type SyncOpRecord = {
  originPeerId: string;
  originEpoch: string;
  originSeq: number;
  hlc: string;
  domain: SyncDomain;
  entityKey: string;
  opType: SyncOpType;
  payload: Record<string, unknown>;
  localChangeSeq?: number;
};

export type SyncWatermarkEntry = {
  originPeerId: string;
  originEpoch: string;
  lastSeq: number;
};

/** Compact notification frame pushed over `/ws/group` after any effective local DB commit. */
export type SyncDeltaEvent = {
  type: 'sync_delta';
  localChangeSeq: number;
  domains: SyncDomain[];
  changedChannels: string[];
};

/** Response shape for `GET /api/sync/changes?sinceSeq=lastSeq`. */
export type SyncChangesResponse = {
  latestSeq: number;
  sinceSeq: number;
  domains: SyncDomain[];
  changedChannels: string[];
  ops: SyncOpRecord[];
};

export type ReplicatedNodeRecord = {
  peerId: string;
  displayName: string;
  platform: string;
  rev: number;
  updatedHlc: string;
};

export type ReplicatedAgentRecord = {
  ownerPeerId: string;
  agentId: string;
  name: string;
  isCoordinator: boolean;
  avatarPokemonId: number | null;
  level: number;
  exp: number;
  totalTokens: number;
  everstone: boolean;
  status: 'active' | 'archived';
  boundSessionId: string | null;
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  rev: number;
  deletedAt: string | null;
  updatedHlc: string;
};

export type ReplicatedTaskRecord = {
  ownerPeerId: string;
  taskId: string;
  title: string;
  status: 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';
  priority: 'low' | 'medium' | 'high';
  sortOrder: number;
  description: string;
  avatar: string | null;
  avatarPokemonId: number | null;
  channelId: string | null;
  repos: string[];
  assigneePeerId: string | null;
  assigneeAgentId: string | null;
  rev: number;
  deletedAt: string | null;
  updatedHlc: string;
};

export type ReplicatedSubtaskRecord = {
  ownerPeerId: string;
  subtaskId: string;
  parentTaskId: string;
  title: string;
  status: 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';
  priority: 'low' | 'medium' | 'high';
  sortOrder: number;
  description: string;
  assigneePeerId: string | null;
  assigneeAgentId: string | null;
  rev: number;
  deletedAt: string | null;
  updatedHlc: string;
};

export type ReplicatedTaskMemberRecord = {
  projectOwnerPeerId: string;
  projectId: string;
  agentOwnerPeerId: string;
  agentId: string;
  memberRole: string;
  joinedAt: string;
  unboundAt: string | null;
  rev: number;
  deletedAt: string | null;
  updatedHlc: string;
};

export type ReplicatedReadCursorRecord = {
  readerId: string;
  channelId: string;
  lastReadSortKey: string;
  updatedHlc: string;
};

export type SyncBlobStatus = 'ready' | 'missing' | 'fetching';

export type SyncBlobRecord = {
  sha256: string;
  localPath: string;
  mimeType: string;
  sizeBytes: number;
  status: SyncBlobStatus;
  updatedAt: string;
};

export type GroupMessageSortCursor = {
  beforeCursor?: string;
  afterCursor?: string;
  sortKey?: string;
};

/** Lightweight `/ws/group-sync` neighbor-topology frame enabling 2-hop online reachability (e.g. Win <-> Mac <-> Xiaoxin). */
export type PeerNeighborsSyncFrame = {
  type: 'peer_neighbors';
  peerId: string;
  onlineNeighborPeerIds: string[];
};
