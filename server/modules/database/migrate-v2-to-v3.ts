import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import DatabaseConstructor, { type Database } from 'better-sqlite3';

import { calcAgentProgression } from '@shared/pokemonEvolution.js';
import {
  buildCanonicalDmChannelId,
  buildLegacyMessageSortKey,
  computeDeterministicProjectChannelId,
  createHlcClock,
  isGlobalProjectChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { tableExists } from '@/modules/database/sqlite-helpers.js';
import { resolveFridayDatabasePath, resolveFridayDataDir } from '@/shared/data-dir.js';

export type MigrateV210ToV300Options = {
  db?: Database;
  dbPath?: string;
  nodesFilePath?: string;
  selfPeerId?: string;
  selfDisplayName?: string;
  selfPlatform?: string;
  /** Optional explicit extra oldNodeId -> peerId overrides (e.g. for tests). */
  nodeIdMap?: Record<string, string>;
};

export type MigrateV210ToV300Report = {
  selfPeerId: string;
  alreadyMigrated: boolean;
  nodesFileUpdated: boolean;
  mappedNodeIds: Record<string, string>;
  mergedDmChannels: number;
  migratedProjectChannels: number;
  rewrittenMessages: number;
  backfilledSortKeys: number;
  migratedCursors: number;
  rewrittenImBindings: number;
  seededAgents: number;
  seededTasks: number;
  seededSubtasks: number;
  seededMembers: number;
  seededMessages: number;
  emittedSyncOps: number;
};

type LegacyStoredNode = {
  id: string;
  peerId?: string;
  name?: string;
  remoteHostname?: string;
  platform?: string;
  url: string;
  token: string;
  insecureTls?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

type LegacyNodesFile = {
  selfId?: string;
  localName?: string;
  nodes?: LegacyStoredNode[];
};

const V3_MIGRATION_CONFIG_KEY = 'v3_local_first_migrated_at';
const INSTANCE_EPOCH_CONFIG_KEY = 'sync_instance_epoch';
const LOCAL_CHANGE_SEQ_CONFIG_KEY = 'sync_local_change_seq';

function parseJsonArray<T = unknown>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseLegacyThreePartProjectChannel(channelId: string): { nodeId: string; taskId: string } | null {
  if (!channelId.startsWith('project:')) return null;
  if (isGlobalProjectChannelId(channelId)) return null;
  const rest = channelId.slice('project:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const nodeId = rest.slice(0, sep).trim();
  const taskId = rest.slice(sep + 1).trim();
  if (!nodeId || !taskId) return null;
  return { nodeId, taskId };
}

function parseLegacyDmChannel(channelId: string): [string, string] | null {
  if (!channelId.startsWith('dm:')) return null;
  const body = channelId.slice(3);
  const sep = body.indexOf('__');
  if (sep <= 0 || sep + 2 >= body.length) return null;
  const a = body.slice(0, sep).trim();
  const b = body.slice(sep + 2).trim();
  if (!a || !b || a === b) return null;
  return [a, b];
}

function rewriteToken(raw: string, mapNodeId: (id: string) => string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (trimmed === 'user:local' || trimmed === USER_GLOBAL_ID) {
    return USER_GLOBAL_ID;
  }
  if (trimmed.startsWith('agent:')) {
    const rest = trimmed.slice('agent:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0 && sep < rest.length - 1) {
      return `agent:${mapNodeId(rest.slice(0, sep))}:${rest.slice(sep + 1)}`;
    }
  }
  if (trimmed.startsWith('task:')) {
    const rest = trimmed.slice('task:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0 && sep < rest.length - 1) {
      return `task:${mapNodeId(rest.slice(0, sep))}:${rest.slice(sep + 1)}`;
    }
  }
  if (trimmed.startsWith('session:')) {
    const rest = trimmed.slice('session:'.length);
    const first = rest.indexOf(':');
    if (first > 0) {
      const second = rest.indexOf(':', first + 1);
      if (second > first + 1 && second < rest.length - 1) {
        return `session:${mapNodeId(rest.slice(0, first))}:${rest.slice(first + 1, second)}:${rest.slice(second + 1)}`;
      }
    }
  }
  return trimmed;
}

function rewriteContentMentions(content: string, mapNodeId: (id: string) => string): string {
  if (!content || !content.includes('@{')) return content;
  return content.replace(/@\{([^}]+)\}/g, (_match, inner: string) => {
    return `@{${rewriteToken(inner, mapNodeId)}}`;
  });
}

const MIGRATION_PEER_ID_PATTERN = /^[a-zA-Z0-9._-]{3,64}$/;

function isValidMigrationPeerId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(trimmed && trimmed !== 'local' && trimmed !== 'hub' && MIGRATION_PEER_ID_PATTERN.test(trimmed));
}

function loadAndNormalizeNodesFile(
  nodesFilePath: string | undefined,
  explicitSelfPeerId?: string,
  extraMap?: Record<string, string>,
): {
  selfPeerId: string;
  selfDisplayName: string;
  nodeIdMap: Map<string, string>;
  nodesFileUpdated: boolean;
} {
  const nodeIdMap = new Map<string, string>();
  let parsed: LegacyNodesFile = { nodes: [] };

  if (nodesFilePath && fs.existsSync(nodesFilePath)) {
    try {
      const raw = fs.readFileSync(nodesFilePath, 'utf8');
      parsed = JSON.parse(raw) as LegacyNodesFile;
    } catch {
      parsed = { nodes: [] };
    }
  }

  const explicitCandidate = explicitSelfPeerId?.trim();
  const envCandidate = process.env.FRIDAY_SELF_NODE_ID?.trim();
  const fileSelfIdCandidate = typeof parsed.selfId === 'string' ? parsed.selfId.trim() : '';
  const selfPeerId =
    (isValidMigrationPeerId(explicitCandidate) ? explicitCandidate : '')
    || (isValidMigrationPeerId(envCandidate) ? envCandidate : '')
    || (isValidMigrationPeerId(fileSelfIdCandidate) ? fileSelfIdCandidate : '')
    || `node-${crypto.randomBytes(6).toString('hex')}`;

  nodeIdMap.set('local', selfPeerId);
  nodeIdMap.set('hub', selfPeerId);
  nodeIdMap.set('', selfPeerId);

  if (extraMap) {
    for (const [oldId, peerId] of Object.entries(extraMap)) {
      if (oldId.trim() && peerId.trim()) {
        nodeIdMap.set(oldId.trim(), peerId.trim());
      }
    }
  }

  let nodesFileUpdated = false;
  const dedupedNodes = new Map<string, LegacyStoredNode>();
  const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];

  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) continue;
    const oldId = node.id.trim();
    const canonicalPeerId =
      (typeof node.peerId === 'string' && node.peerId.trim())
      || nodeIdMap.get(oldId)
      || oldId;
    nodeIdMap.set(oldId, canonicalPeerId);
    if (canonicalPeerId !== oldId || node.peerId !== canonicalPeerId) {
      nodesFileUpdated = true;
    }
    if (!dedupedNodes.has(canonicalPeerId)) {
      dedupedNodes.set(canonicalPeerId, {
        ...node,
        id: canonicalPeerId,
        peerId: canonicalPeerId,
      });
    } else {
      nodesFileUpdated = true;
    }
  }

  if (parsed.selfId !== selfPeerId) {
    nodesFileUpdated = true;
  }

  if (nodesFilePath && nodesFileUpdated) {
    const nextPayload = {
      selfId: selfPeerId,
      ...(parsed.localName?.trim() ? { localName: parsed.localName.trim() } : {}),
      nodes: Array.from(dedupedNodes.values()),
    };
    fs.mkdirSync(path.dirname(nodesFilePath), { recursive: true });
    const tmpPath = `${nodesFilePath}.v3mig-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(nextPayload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, nodesFilePath);
  }

  const selfDisplayName = parsed.localName?.trim() || os.hostname() || selfPeerId;
  return { selfPeerId, selfDisplayName, nodeIdMap, nodesFileUpdated };
}

/**
 * Standalone, idempotent one-shot migration from FRIDAY v2.10 to v3.0.0 Local-First format.
 *
 * Isolates ALL legacy compatibility conversions outside runtime business logic:
 * 1. Normalizes `nodes.json` to permanent `peerId` primary key and builds `oldNodeId -> peerId` map.
 * 2. Collision-safely MERGEs legacy DM channels into canonical `dm:<min>__<max>` (`user:global` + `peerId`).
 * 3. Deterministically migrates 3-part `project:<nodeId>:<taskId>` -> `project:<uuidv5(ownerPeerId:taskId)>`.
 * 4. Rewrites `local`/`user:local`/`oldNodeId` across `group_messages`, `group_channels`, `workbench_*`,
 *    `im_channel_bindings`, and `im_bridge_settings`.
 * 5. Backfills deterministic `legacy` `sort_key` (`<created_at_ms13>_0000_legacy:<msg_uid>`),
 *    migrates `group_cursors` -> `replicated_read_cursors`, and seeds local entities into `replicated_*`
 *    + initial `sync_ops` (`rev = 1`).
 */
export function migrateV210ToV300(options: MigrateV210ToV300Options): MigrateV210ToV300Report {
  const ownsDb = !options.db;
  if (!options.db && !options.dbPath) {
    throw new Error('migrateV210ToV300 requires either `db` or `dbPath`');
  }
  const db = options.db ?? new DatabaseConstructor(options.dbPath!);

  try {
    // Ensure v3 schema tables & columns exist before migrating data.
    runMigrations(db);

    // Check migration sentinel BEFORE touching `nodes.json` so subsequent boots are 100% no-op.
    const alreadyRow = db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(V3_MIGRATION_CONFIG_KEY) as { value: string } | undefined;
    if (alreadyRow?.value) {
      const explicitCandidate = options.selfPeerId?.trim();
      const envCandidate = process.env.FRIDAY_SELF_NODE_ID?.trim();
      let existingSelfPeerId =
        (isValidMigrationPeerId(explicitCandidate) ? explicitCandidate : '')
        || (isValidMigrationPeerId(envCandidate) ? envCandidate : '');
      if (!existingSelfPeerId && options.nodesFilePath && fs.existsSync(options.nodesFilePath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(options.nodesFilePath, 'utf8')) as { selfId?: unknown };
          if (isValidMigrationPeerId(raw.selfId)) {
            existingSelfPeerId = raw.selfId.trim();
          }
        } catch {
          // Non-fatal: fallback below.
        }
      }
      return {
        selfPeerId: existingSelfPeerId,
        alreadyMigrated: true,
        nodesFileUpdated: false,
        mappedNodeIds: {},
        mergedDmChannels: 0,
        migratedProjectChannels: 0,
        rewrittenMessages: 0,
        backfilledSortKeys: 0,
        migratedCursors: 0,
        rewrittenImBindings: 0,
        seededAgents: 0,
        seededTasks: 0,
        seededSubtasks: 0,
        seededMembers: 0,
        seededMessages: 0,
        emittedSyncOps: 0,
      };
    }

    const { selfPeerId, selfDisplayName, nodeIdMap, nodesFileUpdated } = loadAndNormalizeNodesFile(
      options.nodesFilePath,
      options.selfPeerId,
      options.nodeIdMap,
    );
    const effectiveDisplayName = options.selfDisplayName?.trim() || selfDisplayName;
    const effectivePlatform = options.selfPlatform?.trim() || process.platform;

    const mapNodeId = (raw: string | null | undefined): string => {
      if (typeof raw !== 'string') return selfPeerId;
      const trimmed = raw.trim();
      if (!trimmed) return selfPeerId;
      return nodeIdMap.get(trimmed) ?? trimmed;
    };

    const report: MigrateV210ToV300Report = {
      selfPeerId,
      alreadyMigrated: false,
      nodesFileUpdated,
      mappedNodeIds: Object.fromEntries(nodeIdMap.entries()),
      mergedDmChannels: 0,
      migratedProjectChannels: 0,
      rewrittenMessages: 0,
      backfilledSortKeys: 0,
      migratedCursors: 0,
      rewrittenImBindings: 0,
      seededAgents: 0,
      seededTasks: 0,
      seededSubtasks: 0,
      seededMembers: 0,
      seededMessages: 0,
      emittedSyncOps: 0,
    };

    const nowIso = new Date().toISOString();
    const channelIdMap = new Map<string, string>();

    const rewriteLegacyChannelId = (rawChannelId: string): string => {
      const trimmed = rawChannelId.trim();
      if (!trimmed || trimmed === 'group') return trimmed;
      const mapped = channelIdMap.get(trimmed);
      if (mapped) return mapped;
      if (trimmed.startsWith('dm:')) {
        const parsedDm = parseLegacyDmChannel(trimmed);
        if (parsedDm) {
          const keyA = rewriteToken(parsedDm[0], mapNodeId);
          const keyB = rewriteToken(parsedDm[1], mapNodeId);
          if (keyA !== keyB) {
            return buildCanonicalDmChannelId(keyA, keyB);
          }
        }
      } else if (trimmed.startsWith('project:')) {
        const legacyProj = parseLegacyThreePartProjectChannel(trimmed);
        if (legacyProj) {
          return computeDeterministicProjectChannelId(mapNodeId(legacyProj.nodeId), legacyProj.taskId);
        }
      }
      return trimmed;
    };

    const tx = db.transaction(() => {
      // ------------------------------------------------------------------
      // 1. Channel ID Rewrite & Collision-Safe DM MERGE + UUIDv5 Projects
      // ------------------------------------------------------------------
      const allChannels = db
        .prepare(
          `SELECT id, kind, title, avatar, project_node_id, project_id, project_status,
                  participants_json, created_at, updated_at
           FROM group_channels`,
        )
        .all() as Array<{
          id: string;
          kind: 'group' | 'dm';
          title: string;
          avatar: string | null;
          project_node_id: string | null;
          project_id: string | null;
          project_status: string | null;
          participants_json: string;
          created_at: string;
          updated_at: string;
        }>;

      type ChannelRow = (typeof allChannels)[number];
      const targetGroups = new Map<string, ChannelRow[]>();

      for (const ch of allChannels) {
        let targetId = ch.id;
        if (ch.kind === 'dm') {
          const parsedDm = parseLegacyDmChannel(ch.id);
          if (parsedDm) {
            const keyA = rewriteToken(parsedDm[0], mapNodeId);
            const keyB = rewriteToken(parsedDm[1], mapNodeId);
            if (keyA !== keyB) {
              targetId = buildCanonicalDmChannelId(keyA, keyB);
            }
          }
        } else if (ch.id.startsWith('project:')) {
          const legacyProj = parseLegacyThreePartProjectChannel(ch.id);
          if (legacyProj) {
            const ownerPeer = mapNodeId(legacyProj.nodeId);
            targetId = computeDeterministicProjectChannelId(ownerPeer, legacyProj.taskId);
            report.migratedProjectChannels += 1;
          }
        }
        channelIdMap.set(ch.id, targetId);
        const list = targetGroups.get(targetId) ?? [];
        list.push(ch);
        targetGroups.set(targetId, list);
      }

      const hasImBindings = tableExists(db, 'im_channel_bindings');
      const hasImSettings = tableExists(db, 'im_bridge_settings');

      for (const [targetId, sourceRows] of targetGroups.entries()) {
        const isMerge = sourceRows.length > 1 || sourceRows[0].id !== targetId;
        if (sourceRows.length > 1 && sourceRows[0].kind === 'dm') {
          report.mergedDmChannels += sourceRows.length - 1;
        }

        // Merge metadata across all source rows collapsing into targetId.
        const mergedParticipants = new Map<string, Record<string, unknown>>();
        let mergedTitle = sourceRows[0].title;
        let mergedAvatar: string | null = null;
        let mergedProjectNodeId: string | null = null;
        let mergedProjectId: string | null = null;
        let mergedProjectStatus: string | null = null;
        let earliestCreated = sourceRows[0].created_at;
        let latestUpdated = sourceRows[0].updated_at;

        for (const row of sourceRows) {
          if (row.avatar && !mergedAvatar) mergedAvatar = row.avatar;
          if (row.project_node_id && !mergedProjectNodeId) mergedProjectNodeId = mapNodeId(row.project_node_id);
          if (row.project_id && !mergedProjectId) mergedProjectId = row.project_id;
          if (row.project_status && !mergedProjectStatus) mergedProjectStatus = row.project_status;
          const legacyProj = parseLegacyThreePartProjectChannel(row.id);
          if (legacyProj) {
            if (!mergedProjectNodeId) mergedProjectNodeId = mapNodeId(legacyProj.nodeId);
            if (!mergedProjectId) mergedProjectId = legacyProj.taskId;
          }
          if (row.created_at && row.created_at < earliestCreated) earliestCreated = row.created_at;
          if (row.updated_at && row.updated_at > latestUpdated) {
            latestUpdated = row.updated_at;
            if (row.title) mergedTitle = row.title;
          }
          const parts = parseJsonArray<Record<string, unknown>>(row.participants_json);
          for (const part of parts) {
            if (!part || typeof part !== 'object') continue;
            const rawKey = typeof part.key === 'string' ? part.key : '';
            const nextKey = rawKey ? rewriteToken(rawKey, mapNodeId) : '';
            if (!nextKey) continue;
            const nextNodeId = nextKey === USER_GLOBAL_ID
              ? selfPeerId
              : mapNodeId(typeof part.nodeId === 'string' ? part.nodeId : 'local');
            mergedParticipants.set(nextKey, {
              ...part,
              key: nextKey,
              nodeId: nextNodeId,
            });
          }
        }

        const participantsJson = JSON.stringify(Array.from(mergedParticipants.values()));
        const canonicalKind = sourceRows[0].kind;

        // Insert or update target row FIRST, then move messages/bindings, then delete old rows.
        db.prepare(
          `INSERT INTO group_channels (
             id, kind, title, avatar, project_node_id, project_id, project_status,
             participants_json, rev, deleted_at, updated_hlc, hidden, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, '', 0, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             avatar = COALESCE(excluded.avatar, group_channels.avatar),
             project_node_id = COALESCE(excluded.project_node_id, group_channels.project_node_id),
             project_id = COALESCE(excluded.project_id, group_channels.project_id),
             project_status = COALESCE(excluded.project_status, group_channels.project_status),
             participants_json = excluded.participants_json,
             created_at = MIN(group_channels.created_at, excluded.created_at),
             updated_at = MAX(group_channels.updated_at, excluded.updated_at)`,
        ).run(
          targetId,
          canonicalKind,
          mergedTitle,
          mergedAvatar,
          mergedProjectNodeId,
          mergedProjectId,
          mergedProjectStatus,
          participantsJson,
          earliestCreated || nowIso,
          latestUpdated || nowIso,
        );

        if (isMerge) {
          for (const row of sourceRows) {
            if (row.id === targetId) continue;
            // Move messages safely: msg_uid is UNIQUE globally across group_messages, so direct channel_id UPDATE is conflict-free!
            db.prepare('UPDATE group_messages SET channel_id = ? WHERE channel_id = ?').run(targetId, row.id);

            if (hasImBindings) {
              const bindings = db
                .prepare('SELECT id, platform FROM im_channel_bindings WHERE friday_channel_id = ?')
                .all(row.id) as Array<{ id: number; platform: string }>;
              for (const b of bindings) {
                const conflict = db
                  .prepare('SELECT id FROM im_channel_bindings WHERE platform = ? AND friday_channel_id = ? LIMIT 1')
                  .get(b.platform, targetId) as { id: number } | undefined;
                if (conflict) {
                  db.prepare('DELETE FROM im_channel_bindings WHERE id = ?').run(b.id);
                } else {
                  db.prepare('UPDATE im_channel_bindings SET friday_channel_id = ?, updated_at = ? WHERE id = ?').run(
                    targetId,
                    nowIso,
                    b.id,
                  );
                }
                report.rewrittenImBindings += 1;
              }
            }

            if (hasImSettings) {
              const res = db
                .prepare('UPDATE im_bridge_settings SET p2p_target_channel_id = ?, updated_at = ? WHERE p2p_target_channel_id = ?')
                .run(targetId, nowIso, row.id);
              report.rewrittenImBindings += res.changes;
            }

            db.prepare('DELETE FROM group_channels WHERE id = ?').run(row.id);
          }
        }
      }

      // 1b. Full-table fallback sweep for orphan `im_channel_bindings` & `im_bridge_settings`
      //     whose legacy channel IDs were not present in `group_channels`.
      if (hasImBindings) {
        const allBindings = db
          .prepare('SELECT id, platform, friday_channel_id FROM im_channel_bindings')
          .all() as Array<{ id: number; platform: string; friday_channel_id: string }>;
        for (const b of allBindings) {
          const nextId = rewriteLegacyChannelId(b.friday_channel_id);
          if (nextId === b.friday_channel_id) continue;
          const conflict = db
            .prepare('SELECT id FROM im_channel_bindings WHERE platform = ? AND friday_channel_id = ? LIMIT 1')
            .get(b.platform, nextId) as { id: number } | undefined;
          if (conflict && conflict.id !== b.id) {
            db.prepare('DELETE FROM im_channel_bindings WHERE id = ?').run(b.id);
          } else {
            db.prepare('UPDATE im_channel_bindings SET friday_channel_id = ?, updated_at = ? WHERE id = ?').run(
              nextId,
              nowIso,
              b.id,
            );
          }
          report.rewrittenImBindings += 1;
        }
      }
      if (hasImSettings) {
        const settingRows = db
          .prepare('SELECT platform, p2p_target_channel_id FROM im_bridge_settings WHERE p2p_target_channel_id IS NOT NULL')
          .all() as Array<{ platform: string; p2p_target_channel_id: string }>;
        for (const row of settingRows) {
          const nextId = rewriteLegacyChannelId(row.p2p_target_channel_id);
          if (nextId === row.p2p_target_channel_id) continue;
          db.prepare('UPDATE im_bridge_settings SET p2p_target_channel_id = ?, updated_at = ? WHERE platform = ?').run(
            nextId,
            nowIso,
            row.platform,
          );
          report.rewrittenImBindings += 1;
        }
      }

      // ------------------------------------------------------------------
      // 2. Rewrite `group_messages` (`node_id`, `mentions_json`, `attachments_json`, `content`, `sort_key`)
      // ------------------------------------------------------------------
      const messages = db
        .prepare(
          `SELECT id, msg_uid, sort_key, channel_id, node_id, content, mentions_json, attachments_json, created_at
           FROM group_messages`,
        )
        .all() as Array<{
          id: number;
          msg_uid: string;
          sort_key: string;
          channel_id: string;
          node_id: string;
          content: string;
          mentions_json: string;
          attachments_json: string;
          created_at: string;
        }>;

      const updateMsgStmt = db.prepare(
        `UPDATE group_messages
         SET sort_key = ?, channel_id = ?, node_id = ?, content = ?, mentions_json = ?, attachments_json = ?
         WHERE id = ?`,
      );

      for (const msg of messages) {
        const nextChannelId = channelIdMap.get(msg.channel_id) ?? msg.channel_id;
        const nextNodeId = mapNodeId(msg.node_id);
        const nextContent = rewriteContentMentions(msg.content, mapNodeId);
        const rawMentions = parseJsonArray<string>(msg.mentions_json);
        const nextMentions = rawMentions.map((m) => (typeof m === 'string' ? rewriteToken(m, mapNodeId) : m));
        const nextMentionsJson = JSON.stringify(nextMentions);

        const rawAtts = parseJsonArray<Record<string, unknown>>(msg.attachments_json);
        const nextAtts = rawAtts.map((att) => {
          if (!att || typeof att !== 'object') return att;
          if (typeof att.nodeId === 'string') {
            return { ...att, nodeId: mapNodeId(att.nodeId) };
          }
          return att;
        });
        const nextAttsJson = JSON.stringify(nextAtts);

        const needsSortKey = !msg.sort_key || !msg.sort_key.trim();
        const nextSortKey = needsSortKey
          ? buildLegacyMessageSortKey(msg.created_at, msg.msg_uid)
          : msg.sort_key;

        if (needsSortKey) {
          report.backfilledSortKeys += 1;
        }
        if (
          needsSortKey
          || nextChannelId !== msg.channel_id
          || nextNodeId !== msg.node_id
          || nextContent !== msg.content
          || nextMentionsJson !== msg.mentions_json
          || nextAttsJson !== msg.attachments_json
        ) {
          updateMsgStmt.run(
            nextSortKey,
            nextChannelId,
            nextNodeId,
            nextContent,
            nextMentionsJson,
            nextAttsJson,
            msg.id,
          );
          report.rewrittenMessages += 1;
        }
      }

      // ------------------------------------------------------------------
      // 3. Migrate `group_cursors` -> `replicated_read_cursors` (Max-CRDT)
      // ------------------------------------------------------------------
      if (tableExists(db, 'group_cursors')) {
        const cursors = db
          .prepare('SELECT reader_id, last_message_id, updated_at FROM group_cursors')
          .all() as Array<{ reader_id: string; last_message_id: number; updated_at: string }>;

        const upsertReadCursor = db.prepare(
          `INSERT INTO replicated_read_cursors (reader_id, channel_id, last_read_sort_key, updated_hlc)
           VALUES (?, ?, ?, '')
           ON CONFLICT(reader_id, channel_id) DO UPDATE SET
             last_read_sort_key = CASE
               WHEN excluded.last_read_sort_key > replicated_read_cursors.last_read_sort_key
                 THEN excluded.last_read_sort_key
               ELSE replicated_read_cursors.last_read_sort_key
             END`,
        );

        for (const cur of cursors) {
          if (!cur.reader_id || cur.reader_id.startsWith('sync:')) continue;
          const atIdx = cur.reader_id.indexOf('@');
          const rawReader = atIdx >= 0 ? cur.reader_id.slice(0, atIdx) : cur.reader_id;
          const rawChannel = atIdx >= 0 ? cur.reader_id.slice(atIdx + 1) : 'group';
          const mappedReader = rewriteToken(rawReader, mapNodeId);
          const mappedChannel = channelIdMap.get(rawChannel) ?? rawChannel;
          const msgRow = db
            .prepare(
              `SELECT sort_key FROM group_messages
               WHERE channel_id = ? AND id <= ?
               ORDER BY sort_key DESC LIMIT 1`,
            )
            .get(mappedChannel, cur.last_message_id) as { sort_key: string } | undefined;
          if (msgRow?.sort_key) {
            upsertReadCursor.run(mappedReader, mappedChannel, msgRow.sort_key);
            report.migratedCursors += 1;
          }
        }
      }

      // Also rewrite any pre-existing rows in `replicated_read_cursors` whose channel_id/reader_id changed.
      if (tableExists(db, 'replicated_read_cursors')) {
        const existingCursors = db
          .prepare('SELECT reader_id, channel_id, last_read_sort_key, updated_hlc FROM replicated_read_cursors')
          .all() as Array<{ reader_id: string; channel_id: string; last_read_sort_key: string; updated_hlc: string }>;
        for (const cur of existingCursors) {
          const mappedReader = rewriteToken(cur.reader_id, mapNodeId);
          const mappedChannel = channelIdMap.get(cur.channel_id) ?? cur.channel_id;
          if (mappedReader === cur.reader_id && mappedChannel === cur.channel_id) continue;
          db.prepare(
            `INSERT INTO replicated_read_cursors (reader_id, channel_id, last_read_sort_key, updated_hlc)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(reader_id, channel_id) DO UPDATE SET
               last_read_sort_key = CASE
                 WHEN excluded.last_read_sort_key > replicated_read_cursors.last_read_sort_key
                   THEN excluded.last_read_sort_key
                 ELSE replicated_read_cursors.last_read_sort_key
               END`,
          ).run(mappedReader, mappedChannel, cur.last_read_sort_key, cur.updated_hlc);
          db.prepare('DELETE FROM replicated_read_cursors WHERE reader_id = ? AND channel_id = ?').run(
            cur.reader_id,
            cur.channel_id,
          );
        }
      }

      // ------------------------------------------------------------------
      // 4. Rewrite `workbench_*` local node_id & assignee_node_id to selfPeerId
      // ------------------------------------------------------------------
      const rewriteNodeColumn = (table: string, col: string) => {
        if (!tableExists(db, table)) return;
        const distinctRows = db
          .prepare(`SELECT DISTINCT ${col} AS val FROM ${table} WHERE ${col} IS NOT NULL`)
          .all() as Array<{ val: string }>;
        for (const row of distinctRows) {
          const mapped = mapNodeId(row.val);
          if (mapped !== row.val) {
            db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(mapped, row.val);
          }
        }
      };

      rewriteNodeColumn('workbench_tasks', 'node_id');
      rewriteNodeColumn('workbench_tasks', 'assignee_node_id');
      rewriteNodeColumn('workbench_task_repos', 'node_id');
      rewriteNodeColumn('workbench_task_sessions', 'node_id');
      rewriteNodeColumn('workbench_task_checklist', 'node_id');
      rewriteNodeColumn('workbench_task_artifacts', 'node_id');
      rewriteNodeColumn('workbench_agents', 'node_id');
      rewriteNodeColumn('workbench_project_members', 'project_node_id');
      rewriteNodeColumn('workbench_project_members', 'agent_node_id');

      // ------------------------------------------------------------------
      // 5. Seed local entities into `replicated_*` (rev = 1) + initial `sync_ops`
      // ------------------------------------------------------------------
      let instanceEpoch = (
        db.prepare('SELECT value FROM app_config WHERE key = ?').get(INSTANCE_EPOCH_CONFIG_KEY) as
          | { value: string }
          | undefined
      )?.value?.trim();
      if (!instanceEpoch) {
        instanceEpoch = crypto.randomBytes(6).toString('hex');
        db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)').run(
          INSTANCE_EPOCH_CONFIG_KEY,
          instanceEpoch,
        );
      }

      const clock = createHlcClock(selfPeerId);
      let originSeq = (
        db
          .prepare('SELECT COALESCE(MAX(origin_seq), 0) AS m FROM sync_ops WHERE origin_peer_id = ? AND origin_epoch = ?')
          .get(selfPeerId, instanceEpoch) as { m: number }
      ).m;
      let localChangeSeq = (
        db.prepare('SELECT COALESCE(MAX(local_change_seq), 0) AS m FROM sync_ops').get() as { m: number }
      ).m;

      const insertSyncOp = db.prepare(
        `INSERT OR IGNORE INTO sync_ops (
           origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const recordSeedOp = (domain: string, entityKey: string, opType: string, payload: Record<string, unknown>) => {
        originSeq += 1;
        localChangeSeq += 1;
        const hlc = clock.tick();
        insertSyncOp.run(
          selfPeerId,
          instanceEpoch,
          originSeq,
          hlc,
          domain,
          entityKey,
          opType,
          JSON.stringify(payload),
          localChangeSeq,
        );
        report.emittedSyncOps += 1;
        return hlc;
      };

      // 5a. Self node -> replicated_nodes
      const selfNodeHlc = recordSeedOp('node', selfPeerId, 'upsert', {
        peerId: selfPeerId,
        displayName: effectiveDisplayName,
        platform: effectivePlatform,
        rev: 1,
      });
      db.prepare(
        `INSERT OR REPLACE INTO replicated_nodes (peer_id, display_name, platform, rev, updated_hlc)
         VALUES (?, ?, ?, 1, ?)`,
      ).run(selfPeerId, effectiveDisplayName, effectivePlatform, selfNodeHlc);

      // 5b. Local workbench_agents -> replicated_agents
      if (tableExists(db, 'workbench_agents')) {
        const localAgents = db
          .prepare(
            `SELECT id, node_id, name, is_coordinator, provider, model, reasoning_effort, service_tier, session_id, avatar_pokemon_id, exp_tokens, everstone, status
             FROM workbench_agents WHERE node_id = ?`,
          )
          .all(selfPeerId) as Array<{
            id: string;
            node_id: string;
            name: string;
            is_coordinator: number;
            provider: string;
            model: string | null;
            reasoning_effort: string | null;
            service_tier: string | null;
            session_id: string | null;
            avatar_pokemon_id: number | null;
            exp_tokens: number;
            everstone: number;
            status: 'active' | 'archived';
          }>;
        for (const ag of localAgents) {
          const totalTokens = Math.max(0, ag.exp_tokens || 0);
          const progress = calcAgentProgression(totalTokens, ag.avatar_pokemon_id, ag.everstone === 1);
          const payload = {
            ownerPeerId: selfPeerId,
            agentId: ag.id,
            name: ag.name,
            isCoordinator: ag.is_coordinator === 1,
            avatarPokemonId: ag.avatar_pokemon_id,
            level: progress.level,
            exp: progress.exp,
            totalTokens,
            everstone: ag.everstone === 1,
            status: ag.status,
            boundSessionId: ag.session_id,
            provider: ag.provider,
            model: ag.model ?? null,
            reasoningEffort: ag.reasoning_effort ?? null,
            serviceTier: ag.service_tier ?? null,
            rev: 1,
            deletedAt: null,
          };
          const hlc = recordSeedOp('agent', `${selfPeerId}:${ag.id}`, 'upsert', payload);
          db.prepare(
            `INSERT OR REPLACE INTO replicated_agents (
               owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id, level, exp, total_tokens,
               everstone, status, bound_session_id, provider, model, reasoning_effort, service_tier, rev, deleted_at, updated_hlc
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
          ).run(
            selfPeerId,
            ag.id,
            ag.name,
            ag.is_coordinator,
            ag.avatar_pokemon_id,
            progress.level,
            progress.exp,
            totalTokens,
            ag.everstone === 1 ? 1 : 0,
            ag.status,
            ag.session_id,
            ag.provider,
            ag.model ?? null,
            ag.reasoning_effort ?? null,
            ag.service_tier ?? null,
            hlc,
          );
          report.seededAgents += 1;
        }
      }

      // 5c. Local workbench_tasks -> replicated_tasks & replicated_subtasks
      if (tableExists(db, 'workbench_tasks')) {
        const localTasks = db
          .prepare(
            `SELECT id, node_id, title, parent_id, status, priority, sort_order, description,
                    avatar, avatar_pokemon_id, assignee_agent_id, assignee_node_id
             FROM workbench_tasks WHERE node_id = ?`,
          )
          .all(selfPeerId) as Array<{
            id: string;
            node_id: string;
            title: string;
            parent_id: string | null;
            status: string;
            priority: string;
            sort_order: number;
            description: string;
            avatar: string | null;
            avatar_pokemon_id: number | null;
            assignee_agent_id: string | null;
            assignee_node_id: string | null;
          }>;

        for (const task of localTasks) {
          if (!task.parent_id) {
            const repos = tableExists(db, 'workbench_task_repos')
              ? (
                  db
                    .prepare('SELECT repo_name FROM workbench_task_repos WHERE node_id = ? AND task_id = ?')
                    .all(selfPeerId, task.id) as Array<{ repo_name: string }>
                ).map((r) => r.repo_name)
              : [];
            const chRow = db
              .prepare('SELECT id FROM group_channels WHERE project_node_id = ? AND project_id = ? LIMIT 1')
              .get(selfPeerId, task.id) as { id: string } | undefined;
            const channelId = chRow?.id ?? null;
            const payload = {
              ownerPeerId: selfPeerId,
              taskId: task.id,
              title: task.title,
              status: task.status,
              priority: task.priority,
              sortOrder: task.sort_order,
              description: task.description,
              avatar: task.avatar,
              avatarPokemonId: task.avatar_pokemon_id,
              channelId,
              repos,
              assigneePeerId: task.assignee_node_id ? mapNodeId(task.assignee_node_id) : null,
              assigneeAgentId: task.assignee_agent_id,
              rev: 1,
              deletedAt: null,
            };
            const hlc = recordSeedOp('task', `${selfPeerId}:${task.id}`, 'upsert', payload);
            db.prepare(
              `INSERT OR REPLACE INTO replicated_tasks (
                 owner_peer_id, task_id, title, status, priority, sort_order, description,
                 avatar, avatar_pokemon_id, channel_id, repos_json, assignee_peer_id, assignee_agent_id,
                 rev, deleted_at, updated_hlc
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
            ).run(
              selfPeerId,
              task.id,
              task.title,
              task.status,
              task.priority,
              task.sort_order,
              task.description,
              task.avatar,
              task.avatar_pokemon_id,
              channelId,
              JSON.stringify(repos),
              payload.assigneePeerId,
              task.assignee_agent_id,
              hlc,
            );
            report.seededTasks += 1;
          } else {
            const payload = {
              ownerPeerId: selfPeerId,
              subtaskId: task.id,
              parentTaskId: task.parent_id,
              title: task.title,
              status: task.status,
              priority: task.priority,
              sortOrder: task.sort_order,
              description: task.description,
              assigneePeerId: task.assignee_node_id ? mapNodeId(task.assignee_node_id) : null,
              assigneeAgentId: task.assignee_agent_id,
              rev: 1,
              deletedAt: null,
            };
            const hlc = recordSeedOp('subtask', `${selfPeerId}:${task.id}`, 'upsert', payload);
            db.prepare(
              `INSERT OR REPLACE INTO replicated_subtasks (
                 owner_peer_id, subtask_id, parent_task_id, title, status, priority, sort_order,
                 description, assignee_peer_id, assignee_agent_id, rev, deleted_at, updated_hlc
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
            ).run(
              selfPeerId,
              task.id,
              task.parent_id,
              task.title,
              task.status,
              task.priority,
              task.sort_order,
              task.description,
              payload.assigneePeerId,
              task.assignee_agent_id,
              hlc,
            );
            report.seededSubtasks += 1;
          }
        }
      }

      // 5d. Local workbench_project_members -> replicated_task_members
      if (tableExists(db, 'workbench_project_members')) {
        const members = db
          .prepare(
            `SELECT project_node_id, project_id, agent_node_id, agent_id, member_role, joined_at, unbound_at
             FROM workbench_project_members WHERE project_node_id = ?`,
          )
          .all(selfPeerId) as Array<{
            project_node_id: string;
            project_id: string;
            agent_node_id: string;
            agent_id: string;
            member_role: string;
            joined_at: string;
            unbound_at: string | null;
          }>;
        for (const m of members) {
          const payload = {
            projectOwnerPeerId: selfPeerId,
            projectId: m.project_id,
            agentOwnerPeerId: mapNodeId(m.agent_node_id),
            agentId: m.agent_id,
            memberRole: m.member_role,
            joinedAt: m.joined_at,
            unboundAt: m.unbound_at,
            rev: 1,
            deletedAt: null,
          };
          const hlc = recordSeedOp(
            'task_member',
            `${selfPeerId}:${m.project_id}:${payload.agentOwnerPeerId}:${m.agent_id}`,
            'upsert',
            payload,
          );
          db.prepare(
            `INSERT OR REPLACE INTO replicated_task_members (
               project_owner_peer_id, project_id, agent_owner_peer_id, agent_id,
               member_role, joined_at, unbound_at, rev, deleted_at, updated_hlc
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
          ).run(
            selfPeerId,
            m.project_id,
            payload.agentOwnerPeerId,
            m.agent_id,
            m.member_role,
            m.joined_at,
            m.unbound_at,
            hlc,
          );
          report.seededMembers += 1;
        }
      }

      // 5e. Seed non-main channels owned by selfPeerId & migrated read cursors into sync_ops
      const ownChannels = db
        .prepare(
          `SELECT id, kind, title, avatar, project_node_id, project_id, project_status, participants_json, created_at, updated_at
           FROM group_channels
           WHERE id != 'group' AND (project_node_id = ? OR kind = 'dm')`,
        )
        .all(selfPeerId) as Array<{
          id: string;
          kind: 'group' | 'dm';
          title: string;
          avatar: string | null;
          project_node_id: string | null;
          project_id: string | null;
          project_status: string | null;
          participants_json: string;
          created_at: string;
          updated_at: string;
        }>;
      for (const ch of ownChannels) {
        recordSeedOp('channel', ch.id, 'upsert', {
          id: ch.id,
          kind: ch.kind,
          title: ch.title,
          avatar: ch.avatar,
          projectNodeId: ch.project_node_id,
          projectId: ch.project_id,
          projectStatus: ch.project_status,
          participants: parseJsonArray(ch.participants_json),
          rev: 1,
          createdAt: ch.created_at,
          updatedAt: ch.updated_at,
        });
      }

      const migratedReadCursors = db
        .prepare('SELECT reader_id, channel_id, last_read_sort_key FROM replicated_read_cursors')
        .all() as Array<{ reader_id: string; channel_id: string; last_read_sort_key: string }>;
      for (const cur of migratedReadCursors) {
        if (!cur.last_read_sort_key) continue;
        recordSeedOp('read_cursor', `${cur.reader_id}@${cur.channel_id}`, 'merge', {
          readerId: cur.reader_id,
          channelId: cur.channel_id,
          lastReadSortKey: cur.last_read_sort_key,
        });
      }

      // 5f. Seed historical `group_messages` into `sync_ops` so upgraded peers merge disjoint history
      //     and wiped/re-paired nodes restore all v2.10 messages with identical `sort_key` & `msg_uid`.
      const historicalMessages = db
        .prepare(
          `SELECT msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name,
                  task_id, task_title, agent_id, session_id, provider, avatar_pokemon_id,
                  kind, background, conclusion, content, artifacts_json, attachments_json,
                  mentions_json, needs_user_attention, created_at
           FROM group_messages
           ORDER BY sort_key ASC, id ASC`,
        )
        .all() as Array<{
          msg_uid: string;
          sort_key: string;
          channel_id: string;
          sender_type: string;
          sender_name: string;
          node_id: string;
          node_name: string;
          task_id: string | null;
          task_title: string | null;
          agent_id: string | null;
          session_id: string | null;
          provider: string | null;
          avatar_pokemon_id: number | null;
          kind: string;
          background: string | null;
          conclusion: string | null;
          content: string;
          artifacts_json: string;
          attachments_json: string;
          mentions_json: string;
          needs_user_attention: number;
          created_at: string;
        }>;
      for (const msg of historicalMessages) {
        recordSeedOp('message', msg.msg_uid, 'append', {
          msgUid: msg.msg_uid,
          sortKey: msg.sort_key,
          channelId: msg.channel_id,
          senderType: msg.sender_type,
          senderName: msg.sender_name,
          nodeId: msg.node_id,
          nodeName: msg.node_name,
          taskId: msg.task_id,
          taskTitle: msg.task_title,
          agentId: msg.agent_id,
          sessionId: msg.session_id,
          provider: msg.provider,
          avatarPokemonId: msg.avatar_pokemon_id,
          kind: msg.kind,
          background: msg.background,
          conclusion: msg.conclusion,
          content: msg.content,
          artifacts: parseJsonArray<string>(msg.artifacts_json),
          attachments: parseJsonArray<Record<string, unknown>>(msg.attachments_json),
          mentions: parseJsonArray<string>(msg.mentions_json),
          needsUserAttention: Boolean(msg.needs_user_attention),
          createdAt: msg.created_at,
        });
        report.seededMessages += 1;
      }

      // Update local watermark & local_change_seq & mark migration done.
      db.prepare(
        `INSERT OR REPLACE INTO sync_watermarks (origin_peer_id, origin_epoch, last_seq, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run(selfPeerId, instanceEpoch, originSeq, nowIso);
      db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)').run(
        LOCAL_CHANGE_SEQ_CONFIG_KEY,
        String(localChangeSeq),
      );
      db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)').run(
        V3_MIGRATION_CONFIG_KEY,
        nowIso,
      );
    });

    // SQLite ignores `PRAGMA foreign_keys` inside transactions: toggle strictly OUTSIDE `tx()`,
    // always restore `ON` in `finally`, and verify zero FK violations immediately after commit.
    db.pragma('foreign_keys = OFF');
    try {
      tx();
    } finally {
      db.pragma('foreign_keys = ON');
    }
    const fkViolations = db.pragma('foreign_key_check') as unknown[];
    if (fkViolations.length > 0) {
      throw new Error(
        `v2.10 -> v3.0.0 migration left ${fkViolations.length} SQLite foreign_key_check violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
      );
    }
    return report;
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

// Standalone CLI execution support:
// `npx tsx server/modules/database/migrate-v2-to-v3.ts --db ~/.friday/auth.db --nodes ~/.friday/nodes.json`
function runCliIfDirect(): void {
  const entry = process.argv[1];
  if (!entry) return;
  const entryHref = pathToFileURL(path.resolve(entry)).href;
  if (import.meta.url !== entryHref) return;

  const args = process.argv.slice(2);
  let dbPath = resolveFridayDatabasePath();
  let nodesFilePath = process.env.FRIDAY_NODES_PATH?.trim() || path.join(resolveFridayDataDir(), 'nodes.json');
  let selfPeerId: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--db' && args[i + 1]) {
      dbPath = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--nodes' && args[i + 1]) {
      nodesFilePath = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--self-peer-id' && args[i + 1]) {
      selfPeerId = args[i + 1];
      i += 1;
    }
  }

  const result = migrateV210ToV300({ dbPath, nodesFilePath, selfPeerId });
  console.log(JSON.stringify(result, null, 2));
}

runCliIfDirect();
