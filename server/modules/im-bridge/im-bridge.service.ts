import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import type { AgentsService } from '@/modules/agents/index.js';
import {
  imBridgeDb,
  userDb,
  userPreferencesDb,
  type FeishuBridgeMode,
  type ImBridgeRepository,
  type ImBridgeSettingsRecord,
  type UpdateImBridgeSettingsPatch,
} from '@/modules/database/index.js';
import {
  isCoordinatorAgentId,
  OWNER_TASK_ID,
  type GroupChatService,
  type GroupMessageOriginMeta,
} from '@/modules/group-chat/index.js';
import {
  buildOutboundFeishuCards,
  sanitizeInboundFeishuText,
} from '@/modules/im-bridge/feishu.cards.js';
import {
  createFeishuTransport,
  probeLarkCliAuthStatus,
  type FeishuBotInfo,
  type FeishuInboundEvent,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
  type LarkCliAuthProbe,
} from '@/modules/im-bridge/feishu.transport.js';
import { resolveFridayDataPath } from '@/shared/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';

export type FeishuBridgePublicConfig = {
  platform: 'feishu';
  enabled: boolean;
  mode: FeishuBridgeMode;
  appId: string;
  hasAppSecret: boolean;
  appSecretMasked: string;
  ownerOpenId: string;
  ownerName: string;
  p2pChatId: string | null;
  updatedAt: string;
};

export type FeishuBridgeCoordinatorInfo = {
  agentId: string | null;
  name: string | null;
  avatarPokemonId: number | null;
  dmChannelId: string | null;
};

export type FeishuBridgeConnectionStatus =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export type FeishuBridgeConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export type FeishuBridgeRuntime = {
  status: FeishuBridgeConnectionStatus;
  state: FeishuBridgeConnectionState;
  connected: boolean;
  mode: FeishuBridgeMode;
  botName: string | null;
  botOpenId: string | null;
  connectedAt: string | null;
  lastError: string | null;
  lastEventAt: string | null;
  larkCliAvailable: boolean;
  larkCliBotReady: boolean;
  ownerOpenId: string | null;
  ownerName: string | null;
};

export type FeishuBridgeStatusResponse = {
  config: FeishuBridgePublicConfig;
  coordinator: FeishuBridgeCoordinatorInfo;
  runtime: FeishuBridgeRuntime;
};

export type FeishuConnectionTestInput = {
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
};

export type FeishuConfigUpdateInput = {
  enabled?: boolean;
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
  ownerOpenId?: string;
  ownerName?: string;
};

export type ImBridgeServiceDependencies = {
  repository?: ImBridgeRepository;
  groupChatService: GroupChatService;
  agentsService?: AgentsService;
  appRoot?: string;
  assetsDir?: string;
  /** Optional override for reading the user's preferred display name (used in tests). */
  getUserDisplayName?: () => string | null | undefined;
  transportFactory?: (options: {
    mode: FeishuBridgeMode;
    appId?: string;
    appSecret?: string;
  }) => FeishuTransport;
  probeLarkCli?: () => Promise<LarkCliAuthProbe>;
};

const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

/**
 * Formats a compact node label for outbound Feishu card footers.
 */
export function formatCompactNodeLabel(
  nodeId: string | null | undefined,
  nodeName: string | null | undefined,
  platform: NodeJS.Platform | null | undefined = process.platform,
  selfPeerId?: string | null,
): string | null {
  const cleanId = (nodeId ?? '').trim();
  const cleanName = (nodeName ?? '').trim();
  const lower = `${cleanId} ${cleanName}`.toLowerCase();

  if (lower.includes('win') || lower.includes('desktop-') || lower.includes('windows')) {
    return 'Win';
  }
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('mbp')) {
    return 'Mac';
  }
  if (lower.includes('linux') || lower.includes('ubuntu')) {
    return 'Linux';
  }
  const isSelf = !cleanId || cleanId === 'local' || (Boolean(selfPeerId) && cleanId === selfPeerId);
  if (isSelf) {
    const resolvedPlatform = platform ?? process.platform;
    if (resolvedPlatform === 'darwin') return 'Mac';
    if (resolvedPlatform === 'win32') return 'Win';
    return 'Linux';
  }
  return cleanName || cleanId;
}

function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••••${trimmed.slice(-3)}`;
}

function toPublicConfig(record: ImBridgeSettingsRecord): FeishuBridgePublicConfig {
  const hasAppSecret = Boolean(record.appSecret.trim());
  return {
    platform: 'feishu',
    enabled: record.enabled,
    mode: record.mode,
    appId: record.appId,
    hasAppSecret,
    appSecretMasked: maskSecret(record.appSecret),
    ownerOpenId: record.ownerOpenId,
    ownerName: record.ownerName,
    p2pChatId: record.p2pChatId,
    updatedAt: record.updatedAt,
  };
}

function isSupportedImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_IMAGE_EXTENSIONS.has(ext);
}

function mapConnectionState(status: FeishuBridgeConnectionStatus): FeishuBridgeConnectionState {
  if (status === 'disabled') return 'disconnected';
  if (status === 'reconnecting') return 'connecting';
  return status;
}

/**
 * FRIDAY v3.2.0 streamlined Feishu IM bridge service:
 * - Strictly 1-to-1 P2P direct connection between the human owner and this node's local active coordinator.
 * - Zero group-chat bindings, zero slash-command interception, zero cross-node outbound bleed.
 * - Atomic first-P2P owner claim (`WHERE owner_open_id = ''`) + strict whitelist + `resetOwner`.
 * - Lossless in-place startup cleanup of legacy `im_channel_bindings` rows while preserving all credentials & dedupe history.
 * Consumed by `server/modules/im-bridge/index.ts` and `im-bridge.routes.ts`.
 */
export function createImBridgeService(deps: ImBridgeServiceDependencies) {
  const repository = deps.repository ?? imBridgeDb;
  const { groupChatService, agentsService } = deps;
  const transportFactory =
    deps.transportFactory
    ?? ((opts) => createFeishuTransport({ mode: opts.mode, appId: opts.appId, appSecret: opts.appSecret }));
  const probeLarkCli = deps.probeLarkCli ?? (() => probeLarkCliAuthStatus());
  const resolveAssetsDir = () => deps.assetsDir ?? groupChatService.getAssetsDir?.() ?? resolveFridayDataPath('assets');

  let activeTransport: FeishuTransport | null = null;
  let unsubscribeOutbound: (() => void) | null = null;
  let started = false;
  let legacyV320Migrated = false;
  let ownerExplicitlyReset = false;
  let lifecycleChain: Promise<void> = Promise.resolve();

  const runLifecycleSerialized = async (fn: () => Promise<void>): Promise<void> => {
    const prev = lifecycleChain;
    let release!: () => void;
    lifecycleChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => undefined);
    try {
      await fn();
    } finally {
      release();
    }
  };

  const inFlightInboundUids = new Set<string>();
  const inFlightOutboundUids = new Set<string>();
  const inFlightExternalIds = new Set<string>();

  // Do NOT read SQLite during factory construction (`server/index.ts` constructs modules
  // before `initializeDatabase()` runs table migrations on fresh installs).
  const runtime: FeishuBridgeRuntime & {
    larkCliOwnerOpenId: string | null;
    larkCliOwnerName: string | null;
  } = {
    status: 'disabled',
    state: 'disconnected',
    connected: false,
    mode: 'lark-cli',
    botName: null,
    botOpenId: null,
    connectedAt: null,
    lastError: null,
    lastEventAt: null,
    larkCliAvailable: false,
    larkCliBotReady: false,
    ownerOpenId: null,
    ownerName: null,
    larkCliOwnerOpenId: null,
    larkCliOwnerName: null,
  };

  const readPreferredUserDisplayName = (): string | null => {
    if (deps.getUserDisplayName) {
      try {
        const custom = deps.getUserDisplayName();
        return typeof custom === 'string' && custom.trim() ? custom.trim() : null;
      } catch {
        return null;
      }
    }
    try {
      const firstUser = userDb.getFirstUser();
      if (!firstUser) return null;
      const prefs = userPreferencesDb.getPreferences(firstUser.id);
      const raw = prefs.userDisplayName;
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    } catch {
      return null;
    }
  };

  const resolveUserDisplayName = (settings?: ImBridgeSettingsRecord): string => {
    const preferred = readPreferredUserDisplayName();
    if (preferred) {
      return preferred;
    }
    const effectiveSettings = settings ?? repository.getSettings('feishu');
    const ownerName = effectiveSettings.ownerName?.trim();
    return ownerName || '我';
  };

  /**
   * Dynamically resolves this node's currently active local coordinator (`总控` / `_friday`)
   * and computes its canonical 1v1 DM channel ID (`dm:agent:<selfPeerId>:<coordId>__user:global`).
   * Never caches stale `sessionId` or display name across restarts, renames, or session resets.
   */
  const resolveLocalCoordinator = (): FeishuBridgeCoordinatorInfo => {
    const selfPeerId = groupChatService.getNodeId();
    if (agentsService) {
      try {
        const activeAgents = agentsService.repository.listAgents({ includeArchived: false });
        const localCoords = activeAgents.filter((agent) => {
          if (agent.status !== 'active') return false;
          const agNode = agent.nodeId?.trim();
          const isLocal = !agNode || agNode === 'local' || agNode === selfPeerId;
          return isLocal && isCoordinatorAgentId(agent.id, { role: agent.role, nodeId: agent.nodeId });
        });
        const preferred =
          localCoords.find((agent) => agent.id === OWNER_TASK_ID || agent.id.endsWith('-high'))
          ?? localCoords[0];
        if (preferred) {
          const agentKey = buildCanonicalAgentKey(selfPeerId, preferred.id);
          return {
            agentId: preferred.id,
            name: preferred.name?.trim() || preferred.id,
            avatarPokemonId: preferred.avatarPokemonId ?? null,
            dmChannelId: buildCanonicalDmChannelId(agentKey, USER_GLOBAL_ID),
          };
        }
      } catch {
        // Fall through to null info when DB is not initialized yet.
      }
    }
    return {
      agentId: null,
      name: null,
      avatarPokemonId: null,
      dmChannelId: null,
    };
  };

  const ensureLegacyV320MigratedOnce = (): { clearedBindings: number; updatedTarget: boolean } => {
    if (legacyV320Migrated) {
      return { clearedBindings: 0, updatedTarget: false };
    }
    try {
      const coord = resolveLocalCoordinator();
      const result = repository.migrateLegacyV320CoordinatorOnly({
        coordinatorDmChannelId: coord.dmChannelId,
        platform: 'feishu',
      });
      legacyV320Migrated = true;
      return result;
    } catch {
      return { clearedBindings: 0, updatedTarget: false };
    }
  };

  const applyTransportStatus = (update: FeishuTransportStatusUpdate) => {
    runtime.status = update.status;
    runtime.state = mapConnectionState(update.status);
    runtime.connected = update.status === 'connected';
    if (update.status === 'connected') {
      runtime.connectedAt = new Date().toISOString();
      runtime.lastError = null;
    } else if (update.error !== undefined) {
      runtime.lastError = update.error;
    }
  };

  const buildRuntimeSnapshot = (settings: ImBridgeSettingsRecord): FeishuBridgeRuntime => {
    const effectiveStatus: FeishuBridgeConnectionStatus = settings.enabled ? runtime.status : 'disabled';
    return {
      status: effectiveStatus,
      state: mapConnectionState(effectiveStatus),
      connected: effectiveStatus === 'connected',
      mode: settings.mode,
      botName: runtime.botName,
      botOpenId: runtime.botOpenId,
      connectedAt: runtime.connectedAt,
      lastError: runtime.lastError,
      lastEventAt: runtime.lastEventAt,
      larkCliAvailable: runtime.larkCliAvailable,
      larkCliBotReady: runtime.larkCliBotReady,
      ownerOpenId: settings.ownerOpenId.trim() || null,
      ownerName: settings.ownerName.trim() || null,
    };
  };

  const buildStatusPayload = (settings?: ImBridgeSettingsRecord): FeishuBridgeStatusResponse => {
    const current = settings ?? repository.getSettings('feishu');
    return {
      config: toPublicConfig(current),
      coordinator: resolveLocalCoordinator(),
      runtime: buildRuntimeSnapshot(current),
    };
  };

  const refreshLarkCliProbe = async (): Promise<LarkCliAuthProbe | null> => {
    try {
      const probe = await probeLarkCli();
      runtime.larkCliAvailable = probe.installed;
      runtime.larkCliBotReady = probe.botReady;
      runtime.larkCliOwnerOpenId = probe.ownerOpenId;
      runtime.larkCliOwnerName = probe.ownerName;
      return probe;
    } catch {
      runtime.larkCliAvailable = false;
      runtime.larkCliBotReady = false;
      return null;
    }
  };

  const buildEphemeralOrActiveTransport = (override?: FeishuConnectionTestInput): FeishuTransport => {
    const settings = repository.getSettings('feishu');
    const mode = override?.mode ?? settings.mode;
    const appId = override?.appId !== undefined ? override.appId.trim() : settings.appId;
    const rawOverrideSecret = override?.appSecret?.trim();
    const appSecret = rawOverrideSecret ? override!.appSecret! : settings.appSecret;
    if (!override && activeTransport && activeTransport.mode === mode) {
      return activeTransport;
    }
    return transportFactory({ mode, appId, appSecret });
  };

  const collectOutboundImageFiles = (message: GroupMessageRecord): string[] => {
    const assetsDir = resolveAssetsDir();
    const candidates: string[] = [];
    if (Array.isArray(message.attachments)) {
      for (const att of message.attachments) {
        if (att.kind !== 'image') continue;
        if (att.originalPath?.trim()) {
          candidates.push(att.originalPath.trim());
        } else if (att.filename?.trim()) {
          candidates.push(path.join(assetsDir, path.basename(att.filename.trim())));
        }
      }
    }
    if (candidates.length === 0 && Array.isArray(message.artifacts)) {
      for (const art of message.artifacts) {
        if (typeof art === 'string' && art.trim() && isSupportedImageFile(art.trim())) {
          candidates.push(art.trim());
        }
      }
    }

    const unique: string[] = [];
    const seen = new Set<string>();
    for (const filePath of candidates) {
      if (!isSupportedImageFile(filePath)) continue;
      const resolved = path.resolve(filePath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      unique.push(resolved);
    }
    return unique;
  };

  /**
   * Outbound FRIDAY -> Feishu relay (v3.2.0 Red Lines 4 & 5):
   * Strictly forwards ONLY when ALL 4 guards pass:
   * 1. `message.channelId === localCoordinatorDmId` (no group / project / other-agent / remote-coord DMs)
   * 2. `message.senderType !== 'user'` && `message.senderType !== 'system'` (zero human/Web UI echo or system noise)
   * 3. `message.nodeId === selfPeerId` && non-remote && non-replay (zero cross-node sync bleed)
   * 4. Not in `inFlightInboundUids` / `inFlightOutboundUids` / `im_message_map` (zero loop or duplicate replay)
   * Pushes 100% of coordinator text and image replies without `important`-mode suppression.
   */
  const handleOutboundMessage = async (
    message: GroupMessageRecord,
    meta?: GroupMessageOriginMeta,
  ): Promise<void> => {
    const settings = repository.getSettings('feishu');
    const transport = activeTransport;
    if (!settings.enabled || !transport || !settings.p2pChatId) {
      return;
    }

    // Guard 2: Never echo human/Web UI messages or system noise back to Feishu.
    if (message.senderType === 'user' || message.senderType === 'system' || message.kind === 'system_fallback') {
      return;
    }

    // Guard 3: Never push remote-node or P2P-replayed messages (zero cross-node bleed).
    const selfPeerId = groupChatService.getNodeId();
    if (meta?.isReplay === true || meta?.origin === 'remote' || message.nodeId !== selfPeerId) {
      return;
    }

    // Guard 1: Strictly match this node's dynamic active coordinator 1v1 DM channel.
    const coord = resolveLocalCoordinator();
    if (!coord.dmChannelId || message.channelId !== coord.dmChannelId) {
      return;
    }

    // Guard 4: Bidirectional idempotent dedupe against inbound loop and replays.
    if (
      inFlightInboundUids.has(message.msgUid)
      || inFlightOutboundUids.has(message.msgUid)
      || repository.hasFridayMessage(message.msgUid, { platform: 'feishu' })
    ) {
      return;
    }
    inFlightOutboundUids.add(message.msgUid);

    try {
      const displayName = coord.name || message.senderName || '总控';
      const nodeTag = formatCompactNodeLabel(message.nodeId, message.nodeName, process.platform, selfPeerId);
      const cards = buildOutboundFeishuCards({
        message,
        senderDisplayName: displayName,
        roleLabel: '总控',
        memberRole: null,
        nodeTag,
      });
      const imageFiles = collectOutboundImageFiles(message);
      const targetChatId = settings.p2pChatId;

      if (activeTransport !== transport) {
        return;
      }

      for (const card of cards) {
        const sent = await transport.sendCard(targetChatId, card);
        repository.recordMessageMap({
          platform: 'feishu',
          fridayMsgUid: message.msgUid,
          externalMsgId: sent.messageId,
          direction: 'out',
        });
      }
      for (const imagePath of imageFiles) {
        try {
          const stat = await fs.stat(imagePath);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_OUTBOUND_IMAGE_BYTES) {
            continue;
          }
          const buffer = await fs.readFile(imagePath);
          const sentImg = await transport.sendImage(targetChatId, buffer, path.basename(imagePath));
          repository.recordMessageMap({
            platform: 'feishu',
            fridayMsgUid: message.msgUid,
            externalMsgId: sentImg.messageId,
            direction: 'out',
          });
        } catch (imgError) {
          console.warn('[ImBridge] Failed to relay outbound image to Feishu:', imagePath, imgError);
        }
      }
    } catch (error) {
      console.error('[ImBridge] Failed to forward outbound coordinator DM to Feishu:', error);
    } finally {
      inFlightOutboundUids.delete(message.msgUid);
    }
  };

  /**
   * Inbound Feishu -> FRIDAY handler (v3.2.0 Red Lines 2, 3, 4 & 6):
   * - Any non-P2P (`chatType !== 'p2p'`) Feishu group message is dropped immediately (0 write, 0 claim).
   * - Atomic first-P2P owner claim (`WHERE owner_open_id = ''`) when unset; strict whitelist once claimed.
   * - Zero slash-command interception (`/dm`, `/group`, `/sync`, `/plan`, `/status` pass through verbatim).
   * - Auto-ensures canonical local coordinator 1v1 DM (`ensureDmChannel`) before writing message.
   */
  const handleInboundEvent = async (event: FeishuInboundEvent): Promise<void> => {
    runtime.lastEventAt = new Date().toISOString();
    const initialSettings = repository.getSettings('feishu');
    if (!initialSettings.enabled) return;

    // Red Line 2: Completely ignore all non-P2P (group) Feishu messages — zero write, zero owner claim.
    if (event.chatType !== 'p2p') {
      return;
    }

    // Only human user messages are eligible for owner claim or delivery.
    const senderOpenId = event.senderOpenId?.trim() || '';
    if (event.senderType !== 'user' || !senderOpenId) {
      return;
    }

    // Red Line 3: Strict whitelist when owner is set; atomic SQL claim when owner is empty.
    let effectiveSettings = initialSettings;
    const configuredOwner = initialSettings.ownerOpenId.trim();
    if (!configuredOwner) {
      const matchedLarkCliName =
        initialSettings.mode === 'lark-cli'
        && runtime.larkCliOwnerOpenId
        && runtime.larkCliOwnerOpenId === senderOpenId
          ? (runtime.larkCliOwnerName || '')
          : '';
      const claimResult = repository.claimOwnerIfUnset({
        ownerOpenId: senderOpenId,
        ownerName: matchedLarkCliName,
        p2pChatId: event.chatId,
      });
      effectiveSettings = claimResult.settings;
      if (claimResult.claimed) {
        ownerExplicitlyReset = false;
      }
      if (!claimResult.claimed && effectiveSettings.ownerOpenId.trim() !== senderOpenId) {
        return;
      }
    } else if (senderOpenId !== configuredOwner) {
      return;
    } else if (initialSettings.p2pChatId !== event.chatId) {
      effectiveSettings = repository.updateSettings({ p2pChatId: event.chatId });
    }

    if (
      inFlightExternalIds.has(event.messageId)
      || repository.hasExternalMessage(event.messageId, 'feishu')
    ) {
      return;
    }
    inFlightExternalIds.add(event.messageId);

    try {
      const coord = resolveLocalCoordinator();
      if (!coord.agentId || !coord.dmChannelId) {
        console.warn('[ImBridge] Skipping inbound Feishu P2P message: no active local coordinator found.');
        return;
      }

      const transport = activeTransport ?? buildEphemeralOrActiveTransport();
      const cleanedText = sanitizeInboundFeishuText(event.text, {
        mentions: event.mentions,
        botOpenId: runtime.botOpenId,
        botName: runtime.botName,
      });

      const downloadedPaths: string[] = [];
      if (event.imageKeys.length > 0) {
        const assetsDir = resolveAssetsDir();
        await fs.mkdir(assetsDir, { recursive: true });
        for (const imageKey of event.imageKeys) {
          const safeKey = imageKey.replace(/[^a-zA-Z0-9_-]/g, '_');
          const filename = `${Date.now()}-${Math.round(Math.random() * 1e6)}-feishu-${safeKey}.png`;
          const destPath = path.join(assetsDir, filename);
          try {
            const dl = await transport.downloadMessageImage(event.messageId, imageKey, destPath);
            downloadedPaths.push(dl.path);
          } catch (dlError) {
            console.warn('[ImBridge] Failed to download Feishu inbound image:', imageKey, dlError);
          }
        }
      }

      const content = cleanedText || (downloadedPaths.length > 0 ? '[飞书图片]' : '');
      if (!content) return;

      // Ensure local coordinator 1v1 DM channel exists with complete participants (e.g. fresh Win node).
      const selfPeerId = groupChatService.getNodeId();
      const dmRes = await groupChatService.ensureDmChannel({
        toAgentId: coord.agentId,
        toNodeId: selfPeerId,
        callerActorKey: USER_GLOBAL_ID,
      });

      const fridayMsgUid = crypto.randomUUID();
      inFlightInboundUids.add(fridayMsgUid);
      try {
        await groupChatService.sendMessage({
          msgUid: fridayMsgUid,
          channelId: dmRes.channel.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          senderName: resolveUserDisplayName(effectiveSettings),
          content,
          ...(downloadedPaths.length > 0 ? { artifacts: downloadedPaths } : {}),
        });
        repository.recordMessageMap({
          platform: 'feishu',
          fridayMsgUid,
          externalMsgId: event.messageId,
          direction: 'in',
        });
      } finally {
        inFlightInboundUids.delete(fridayMsgUid);
      }
    } finally {
      inFlightExternalIds.delete(event.messageId);
    }
  };

  const stopUnlocked = async (): Promise<void> => {
    started = false;
    if (unsubscribeOutbound) {
      unsubscribeOutbound();
      unsubscribeOutbound = null;
    }
    const transport = activeTransport;
    activeTransport = null;
    if (transport) {
      await transport.stop().catch((error) => {
        console.warn('[ImBridge] Error stopping Feishu transport:', error);
      });
    }
    runtime.connected = false;
    const nextStatus = repository.getSettings('feishu').enabled ? 'reconnecting' : 'disabled';
    runtime.status = nextStatus;
    runtime.state = mapConnectionState(nextStatus);
  };

  const stop = (): Promise<void> => runLifecycleSerialized(stopUnlocked);

  const startUnlocked = async (): Promise<void> => {
    ensureLegacyV320MigratedOnce();
    const settings = repository.getSettings('feishu');
    runtime.mode = settings.mode;

    if (!settings.enabled) {
      await stopUnlocked();
      runtime.status = 'disabled';
      runtime.state = 'disconnected';
      runtime.lastError = null;
      return;
    }

    if (started && activeTransport && activeTransport.mode === settings.mode) {
      return;
    }

    await stopUnlocked();
    runtime.status = 'connecting';
    runtime.state = 'connecting';
    runtime.lastError = null;

    const transport = transportFactory({
      mode: settings.mode,
      appId: settings.appId,
      appSecret: settings.appSecret,
    });
    activeTransport = transport;

    const botInfo = await transport.getBotInfo().catch((error): FeishuBotInfo => ({
      reachable: false,
      botName: null,
      botOpenId: null,
      ownerOpenId: null,
      ownerName: null,
      error: error instanceof Error ? error.message : String(error),
    }));

    if (botInfo.botName) runtime.botName = botInfo.botName;
    if (botInfo.botOpenId) runtime.botOpenId = botInfo.botOpenId;
    if (botInfo.larkCliReady !== undefined) {
      runtime.larkCliAvailable = true;
      runtime.larkCliBotReady = botInfo.larkCliReady;
    }
    if (botInfo.ownerOpenId) {
      runtime.larkCliOwnerOpenId = botInfo.ownerOpenId;
    }
    if (botInfo.ownerName) {
      runtime.larkCliOwnerName = botInfo.ownerName;
    }

    // Auto-populate detected owner OpenID/name on first lark-cli enable if unset (skip after explicit reset-owner).
    if (
      settings.mode === 'lark-cli'
      && !ownerExplicitlyReset
      && !settings.ownerOpenId.trim()
      && botInfo.ownerOpenId
    ) {
      repository.claimOwnerIfUnset({
        ownerOpenId: botInfo.ownerOpenId,
        ownerName: botInfo.ownerName ?? '',
      });
    }

    unsubscribeOutbound = groupChatService.onMessageCreated((message, meta) => {
      void handleOutboundMessage(message, meta).catch((error) => {
        console.error('[ImBridge] Outbound listener error:', error);
      });
    });

    try {
      await transport.start(
        (event) => handleInboundEvent(event),
        (statusUpdate) => applyTransportStatus(statusUpdate),
      );
      started = true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      started = false;
      if (unsubscribeOutbound) {
        unsubscribeOutbound();
        unsubscribeOutbound = null;
      }
      if (activeTransport === transport) {
        activeTransport = null;
      }
      await transport.stop().catch(() => undefined);
      runtime.status = 'error';
      runtime.state = 'error';
      runtime.connected = false;
      runtime.lastError = msg;
      console.error('[ImBridge] Failed to start Feishu transport:', msg);
    }
  };

  const start = (): Promise<void> => runLifecycleSerialized(startUnlocked);

  const getStatus = async (): Promise<FeishuBridgeStatusResponse> => {
    ensureLegacyV320MigratedOnce();
    const settings = repository.getSettings('feishu');
    runtime.mode = settings.mode;
    if (!settings.enabled) {
      runtime.status = 'disabled';
      runtime.state = 'disconnected';
      runtime.connected = false;
    }
    if (settings.mode === 'lark-cli') {
      await refreshLarkCliProbe();
    }
    return buildStatusPayload(repository.getSettings('feishu'));
  };

  const updateConfig = async (
    patch: FeishuConfigUpdateInput,
  ): Promise<FeishuBridgeStatusResponse> => {
    ensureLegacyV320MigratedOnce();
    const effectivePatch: UpdateImBridgeSettingsPatch = {
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.appId !== undefined ? { appId: patch.appId } : {}),
      ...(patch.ownerOpenId !== undefined ? { ownerOpenId: patch.ownerOpenId } : {}),
      ...(patch.ownerName !== undefined ? { ownerName: patch.ownerName } : {}),
    };
    if (typeof patch.ownerOpenId === 'string' && patch.ownerOpenId.trim() !== '') {
      ownerExplicitlyReset = false;
    }
    // Preserve existing stored appSecret when caller omits it or sends an empty/whitespace string.
    if (typeof patch.appSecret === 'string' && patch.appSecret.trim() !== '') {
      effectivePatch.appSecret = patch.appSecret;
    }

    const updated = repository.updateSettings(effectivePatch, 'feishu');
    runtime.mode = updated.mode;

    if (updated.enabled) {
      await stop();
      await start();
    } else {
      await stop();
      runtime.status = 'disabled';
      runtime.state = 'disconnected';
      runtime.lastError = null;
    }

    return buildStatusPayload(repository.getSettings('feishu'));
  };

  const resetOwner = (): FeishuBridgeStatusResponse => {
    ensureLegacyV320MigratedOnce();
    ownerExplicitlyReset = true;
    runtime.larkCliOwnerOpenId = null;
    runtime.larkCliOwnerName = null;
    const updated = repository.resetOwner('feishu');
    return buildStatusPayload(updated);
  };

  const testConnection = async (input?: FeishuConnectionTestInput): Promise<FeishuBotInfo> => {
    ensureLegacyV320MigratedOnce();
    const hasOverride =
      input !== undefined
      && (input.mode !== undefined || input.appId !== undefined || input.appSecret !== undefined);
    const transport = buildEphemeralOrActiveTransport(input);
    const info = await transport.getBotInfo();
    if (!hasOverride) {
      if (info.botName) runtime.botName = info.botName;
      if (info.botOpenId) runtime.botOpenId = info.botOpenId;
      if (info.ownerOpenId) runtime.larkCliOwnerOpenId = info.ownerOpenId;
      if (info.ownerName) runtime.larkCliOwnerName = info.ownerName;
      if (info.larkCliReady !== undefined) {
        runtime.larkCliAvailable = true;
        runtime.larkCliBotReady = info.larkCliReady;
      }
    }
    return info;
  };

  const startIfEnabled = async (): Promise<void> => {
    ensureLegacyV320MigratedOnce();
    const settings = repository.getSettings('feishu');
    if (settings.enabled) {
      await start();
    }
  };

  return {
    repository,
    start,
    stop,
    startIfEnabled,
    getStatus,
    updateConfig,
    resetOwner,
    testConnection,
    resolveLocalCoordinator,
    handleInboundEvent,
    handleOutboundMessage,
  };
}

export type ImBridgeService = ReturnType<typeof createImBridgeService>;
