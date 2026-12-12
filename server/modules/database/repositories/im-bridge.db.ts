import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

export type ImBridgePlatform = 'feishu';
export type FeishuBridgeMode = 'lark-cli' | 'sdk';
export type ImSyncMode = 'all' | 'important';
export type ImChannelKind = 'group' | 'project' | 'dm';
export type ImMessageDirection = 'in' | 'out';

export type ImBridgeSettingsRecord = {
  platform: ImBridgePlatform;
  enabled: boolean;
  mode: FeishuBridgeMode;
  appId: string;
  appSecret: string;
  ownerOpenId: string;
  ownerName: string;
  defaultSyncMode: ImSyncMode;
  p2pTargetChannelId: string;
  p2pChatId: string | null;
  updatedAt: string;
};

export type UpdateImBridgeSettingsPatch = {
  enabled?: boolean;
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
  ownerOpenId?: string;
  ownerName?: string;
  defaultSyncMode?: ImSyncMode;
  p2pTargetChannelId?: string;
  p2pChatId?: string | null;
};

export type ImChannelBindingRecord = {
  id: number;
  platform: ImBridgePlatform;
  fridayChannelId: string;
  fridayChannelTitle: string;
  fridayChannelKind: ImChannelKind;
  externalChatId: string;
  externalChatName: string;
  syncMode: ImSyncMode;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CreateImChannelBindingInput = {
  platform?: ImBridgePlatform;
  fridayChannelId: string;
  fridayChannelTitle: string;
  fridayChannelKind: ImChannelKind;
  externalChatId: string;
  externalChatName: string;
  syncMode?: ImSyncMode;
  enabled?: boolean;
};

export type UpdateImChannelBindingPatch = {
  fridayChannelTitle?: string;
  externalChatName?: string;
  syncMode?: ImSyncMode;
  enabled?: boolean;
};

export type ImMessageMapRecord = {
  id: number;
  platform: ImBridgePlatform;
  fridayMsgUid: string;
  externalMsgId: string;
  direction: ImMessageDirection;
  createdAt: string;
};

type SettingsRow = {
  platform: string;
  enabled: number;
  mode: string;
  app_id: string;
  app_secret: string;
  owner_open_id: string;
  owner_name: string;
  default_sync_mode: string;
  p2p_target_channel_id: string;
  p2p_chat_id: string | null;
  updated_at: string;
};

type BindingRow = {
  id: number;
  platform: string;
  friday_channel_id: string;
  friday_channel_title: string;
  friday_channel_kind: string;
  external_chat_id: string;
  external_chat_name: string;
  sync_mode: string;
  enabled: number;
  created_at: string;
  updated_at: string;
};

type MessageMapRow = {
  id: number;
  platform: string;
  friday_msg_uid: string;
  external_msg_id: string;
  direction: string;
  created_at: string;
};

function mapSettingsRow(row: SettingsRow): ImBridgeSettingsRecord {
  return {
    platform: 'feishu',
    enabled: Boolean(row.enabled),
    mode: row.mode === 'sdk' ? 'sdk' : 'lark-cli',
    appId: row.app_id ?? '',
    appSecret: row.app_secret ?? '',
    ownerOpenId: row.owner_open_id ?? '',
    ownerName: row.owner_name ?? '',
    defaultSyncMode: row.default_sync_mode === 'important' ? 'important' : 'all',
    p2pTargetChannelId: row.p2p_target_channel_id?.trim() || 'group',
    p2pChatId: row.p2p_chat_id?.trim() || null,
    updatedAt: row.updated_at,
  };
}

function mapBindingRow(row: BindingRow): ImChannelBindingRecord {
  const kind: ImChannelKind =
    row.friday_channel_kind === 'group' || row.friday_channel_kind === 'dm'
      ? row.friday_channel_kind
      : 'project';
  return {
    id: row.id,
    platform: 'feishu',
    fridayChannelId: row.friday_channel_id,
    fridayChannelTitle: row.friday_channel_title ?? '',
    fridayChannelKind: kind,
    externalChatId: row.external_chat_id,
    externalChatName: row.external_chat_name ?? '',
    syncMode: row.sync_mode === 'important' ? 'important' : 'all',
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessageMapRow(row: MessageMapRow): ImMessageMapRecord {
  return {
    id: row.id,
    platform: 'feishu',
    fridayMsgUid: row.friday_msg_uid,
    externalMsgId: row.external_msg_id,
    direction: row.direction === 'in' ? 'in' : 'out',
    createdAt: row.created_at,
  };
}

/**
 * SQLite repository for FRIDAY <-> external IM bridge settings, channel bindings, and
 * bidirectional deduplication / loop-prevention message maps. Consumed by `server/modules/im-bridge/`.
 */
export function createImBridgeRepository(resolveDb: () => Database = getConnection) {
  const ensureSettingsRow = (platform: ImBridgePlatform = 'feishu'): ImBridgeSettingsRecord => {
    const db = resolveDb();
    const existing = db
      .prepare('SELECT * FROM im_bridge_settings WHERE platform = ?')
      .get(platform) as SettingsRow | undefined;
    if (existing) {
      return mapSettingsRow(existing);
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO im_bridge_settings (
        platform, enabled, mode, app_id, app_secret, owner_open_id, owner_name,
        default_sync_mode, p2p_target_channel_id, p2p_chat_id, updated_at
      ) VALUES (?, 0, 'lark-cli', '', '', '', '', 'all', 'group', NULL, ?)
    `).run(platform, nowIso);

    const inserted = db
      .prepare('SELECT * FROM im_bridge_settings WHERE platform = ?')
      .get(platform) as SettingsRow;
    return mapSettingsRow(inserted);
  };

  const getSettings = (platform: ImBridgePlatform = 'feishu'): ImBridgeSettingsRecord =>
    ensureSettingsRow(platform);

  const updateSettings = (
    patch: UpdateImBridgeSettingsPatch,
    platform: ImBridgePlatform = 'feishu',
  ): ImBridgeSettingsRecord => {
    const db = resolveDb();
    const current = ensureSettingsRow(platform);
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (current.enabled ? 1 : 0);
    const nextMode = patch.mode ?? current.mode;
    const nextAppId = patch.appId !== undefined ? patch.appId.trim() : current.appId;
    const nextAppSecret = patch.appSecret !== undefined ? patch.appSecret : current.appSecret;
    const nextOwnerOpenId = patch.ownerOpenId !== undefined ? patch.ownerOpenId.trim() : current.ownerOpenId;
    const nextOwnerName = patch.ownerName !== undefined ? patch.ownerName.trim() : current.ownerName;
    const nextDefaultSyncMode = patch.defaultSyncMode ?? current.defaultSyncMode;
    const nextP2pTarget = patch.p2pTargetChannelId !== undefined
      ? (patch.p2pTargetChannelId.trim() || 'group')
      : current.p2pTargetChannelId;
    const nextP2pChatId = patch.p2pChatId !== undefined
      ? (patch.p2pChatId?.trim() || null)
      : current.p2pChatId;
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE im_bridge_settings
      SET enabled = ?,
          mode = ?,
          app_id = ?,
          app_secret = ?,
          owner_open_id = ?,
          owner_name = ?,
          default_sync_mode = ?,
          p2p_target_channel_id = ?,
          p2p_chat_id = ?,
          updated_at = ?
      WHERE platform = ?
    `).run(
      nextEnabled,
      nextMode,
      nextAppId,
      nextAppSecret,
      nextOwnerOpenId,
      nextOwnerName,
      nextDefaultSyncMode,
      nextP2pTarget,
      nextP2pChatId,
      nowIso,
      platform,
    );

    return getSettings(platform);
  };

  /**
   * Atomically claims ownership on the first inbound P2P message from a human user when
   * `owner_open_id` is empty. SQLite's conditional `WHERE TRIM(COALESCE(owner_open_id, '')) = ''`
   * ensures concurrent P2P messages can never race and overwrite an already-claimed owner.
   */
  const claimOwnerIfUnset = (
    input: {
      ownerOpenId: string;
      ownerName?: string;
      p2pChatId?: string | null;
    },
    platform: ImBridgePlatform = 'feishu',
  ): { claimed: boolean; settings: ImBridgeSettingsRecord } => {
    const cleanOpenId = input.ownerOpenId.trim();
    if (!cleanOpenId) {
      return { claimed: false, settings: ensureSettingsRow(platform) };
    }
    const db = resolveDb();
    ensureSettingsRow(platform);
    const cleanName = input.ownerName?.trim() || '';
    const cleanChatId = input.p2pChatId?.trim() || '';
    const nowIso = new Date().toISOString();
    const res = db.prepare(`
      UPDATE im_bridge_settings
      SET owner_open_id = ?,
          owner_name = CASE WHEN ? != '' THEN ? ELSE owner_name END,
          p2p_chat_id = COALESCE(NULLIF(?, ''), p2p_chat_id),
          updated_at = ?
      WHERE platform = ? AND TRIM(COALESCE(owner_open_id, '')) = ''
    `).run(cleanOpenId, cleanName, cleanName, cleanChatId, nowIso, platform);
    return {
      claimed: res.changes > 0,
      settings: getSettings(platform),
    };
  };

  /**
   * Clears only owner binding fields (`owner_open_id`, `owner_name`, `p2p_chat_id`),
   * preserving `enabled`, `mode`, `app_id`, and `app_secret`.
   */
  const resetOwner = (platform: ImBridgePlatform = 'feishu'): ImBridgeSettingsRecord => {
    const db = resolveDb();
    ensureSettingsRow(platform);
    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE im_bridge_settings
      SET owner_open_id = '',
          owner_name = '',
          p2p_chat_id = NULL,
          updated_at = ?
      WHERE platform = ?
    `).run(nowIso, platform);
    return getSettings(platform);
  };

  /**
   * Lossless v3.2.0 in-place cleanup: clears retired `im_channel_bindings` rows and points any
   * legacy `p2p_target_channel_id` at the node's canonical coordinator 1v1 DM channel ID while
   * preserving `enabled`, `mode`, `app_id`, `app_secret`, `owner_open_id`, `owner_name`,
   * `p2p_chat_id`, and `im_message_map` history untouched. Idempotent across repeated calls.
   */
  const migrateLegacyV320CoordinatorOnly = (
    options: { coordinatorDmChannelId?: string | null; platform?: ImBridgePlatform } = {},
  ): { clearedBindings: number; updatedTarget: boolean } => {
    const db = resolveDb();
    const platform = options.platform ?? 'feishu';
    ensureSettingsRow(platform);

    let clearedBindings = 0;
    try {
      const hasBindingsTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'im_channel_bindings'")
        .get();
      if (hasBindingsTable) {
        const res = db.prepare('DELETE FROM im_channel_bindings WHERE platform = ?').run(platform);
        clearedBindings = Number(res.changes ?? 0);
      }
    } catch {
      // Ignore if legacy table was never created in isolated tests.
    }

    let updatedTarget = false;
    const cleanDmId = options.coordinatorDmChannelId?.trim() || '';
    if (cleanDmId) {
      const current = getSettings(platform);
      if (current.p2pTargetChannelId !== cleanDmId) {
        db.prepare(`
          UPDATE im_bridge_settings
          SET p2p_target_channel_id = ?,
              updated_at = ?
          WHERE platform = ?
        `).run(cleanDmId, new Date().toISOString(), platform);
        updatedTarget = true;
      }
    }

    return { clearedBindings, updatedTarget };
  };

  const listBindings = (platform: ImBridgePlatform = 'feishu'): ImChannelBindingRecord[] => {
    const db = resolveDb();
    const rows = db
      .prepare('SELECT * FROM im_channel_bindings WHERE platform = ? ORDER BY id ASC')
      .all(platform) as BindingRow[];
    return rows.map(mapBindingRow);
  };

  const getBindingById = (id: number): ImChannelBindingRecord | null => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM im_channel_bindings WHERE id = ?')
      .get(id) as BindingRow | undefined;
    return row ? mapBindingRow(row) : null;
  };

  const getBindingByFridayChannelId = (
    fridayChannelId: string,
    platform: ImBridgePlatform = 'feishu',
  ): ImChannelBindingRecord | null => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM im_channel_bindings WHERE platform = ? AND friday_channel_id = ?')
      .get(platform, fridayChannelId.trim()) as BindingRow | undefined;
    return row ? mapBindingRow(row) : null;
  };

  const getBindingByExternalChatId = (
    externalChatId: string,
    platform: ImBridgePlatform = 'feishu',
  ): ImChannelBindingRecord | null => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM im_channel_bindings WHERE platform = ? AND external_chat_id = ?')
      .get(platform, externalChatId.trim()) as BindingRow | undefined;
    return row ? mapBindingRow(row) : null;
  };

  const createBinding = (input: CreateImChannelBindingInput): ImChannelBindingRecord => {
    const db = resolveDb();
    const platform = input.platform ?? 'feishu';
    const nowIso = new Date().toISOString();
    const result = db.prepare(`
      INSERT INTO im_channel_bindings (
        platform, friday_channel_id, friday_channel_title, friday_channel_kind,
        external_chat_id, external_chat_name, sync_mode, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      platform,
      input.fridayChannelId.trim(),
      input.fridayChannelTitle.trim(),
      input.fridayChannelKind,
      input.externalChatId.trim(),
      input.externalChatName.trim(),
      input.syncMode ?? 'all',
      input.enabled === false ? 0 : 1,
      nowIso,
      nowIso,
    );
    const created = getBindingById(Number(result.lastInsertRowid));
    if (!created) {
      throw new Error('Failed to read newly inserted IM channel binding');
    }
    return created;
  };

  const updateBinding = (
    id: number,
    patch: UpdateImChannelBindingPatch,
  ): ImChannelBindingRecord | null => {
    const db = resolveDb();
    const current = getBindingById(id);
    if (!current) return null;

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE im_channel_bindings
      SET friday_channel_title = ?,
          external_chat_name = ?,
          sync_mode = ?,
          enabled = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.fridayChannelTitle !== undefined ? patch.fridayChannelTitle.trim() : current.fridayChannelTitle,
      patch.externalChatName !== undefined ? patch.externalChatName.trim() : current.externalChatName,
      patch.syncMode ?? current.syncMode,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (current.enabled ? 1 : 0),
      nowIso,
      id,
    );

    return getBindingById(id);
  };

  const deleteBinding = (id: number): boolean => {
    const db = resolveDb();
    const result = db.prepare('DELETE FROM im_channel_bindings WHERE id = ?').run(id);
    return result.changes > 0;
  };

  const recordMessageMap = (input: {
    platform?: ImBridgePlatform;
    fridayMsgUid: string;
    externalMsgId: string;
    direction: ImMessageDirection;
  }): ImMessageMapRecord | null => {
    const db = resolveDb();
    const platform = input.platform ?? 'feishu';
    const fridayUid = input.fridayMsgUid.trim();
    const externalId = input.externalMsgId.trim();
    if (!fridayUid || !externalId) return null;

    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO im_message_map (
        platform, friday_msg_uid, external_msg_id, direction, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(platform, fridayUid, externalId, input.direction, nowIso);

    const row = db
      .prepare(
        'SELECT * FROM im_message_map WHERE platform = ? AND friday_msg_uid = ? AND external_msg_id = ?',
      )
      .get(platform, fridayUid, externalId) as MessageMapRow | undefined;
    return row ? mapMessageMapRow(row) : null;
  };

  const hasExternalMessage = (
    externalMsgId: string,
    platform: ImBridgePlatform = 'feishu',
  ): boolean => {
    const clean = externalMsgId.trim();
    if (!clean) return false;
    const db = resolveDb();
    const row = db
      .prepare('SELECT 1 AS found FROM im_message_map WHERE platform = ? AND external_msg_id = ? LIMIT 1')
      .get(platform, clean) as { found: number } | undefined;
    return Boolean(row);
  };

  const hasFridayMessage = (
    fridayMsgUid: string,
    options?: { platform?: ImBridgePlatform; direction?: ImMessageDirection },
  ): boolean => {
    const clean = fridayMsgUid.trim();
    if (!clean) return false;
    const db = resolveDb();
    const platform = options?.platform ?? 'feishu';
    const row = options?.direction
      ? (db
          .prepare(
            'SELECT 1 AS found FROM im_message_map WHERE platform = ? AND friday_msg_uid = ? AND direction = ? LIMIT 1',
          )
          .get(platform, clean, options.direction) as { found: number } | undefined)
      : (db
          .prepare('SELECT 1 AS found FROM im_message_map WHERE platform = ? AND friday_msg_uid = ? LIMIT 1')
          .get(platform, clean) as { found: number } | undefined);
    return Boolean(row);
  };

  return {
    getSettings,
    updateSettings,
    claimOwnerIfUnset,
    resetOwner,
    migrateLegacyV320CoordinatorOnly,
    listBindings,
    getBindingById,
    getBindingByFridayChannelId,
    getBindingByExternalChatId,
    createBinding,
    updateBinding,
    deleteBinding,
    recordMessageMap,
    hasExternalMessage,
    hasFridayMessage,
  };
}

export type ImBridgeRepository = ReturnType<typeof createImBridgeRepository>;

/** Default SQLite IM bridge repository singleton consumed by `server/modules/im-bridge/`. */
export const imBridgeDb = createImBridgeRepository();
