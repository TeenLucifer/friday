import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  parseCanonicalDmChannelId,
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
  type ImChannelBindingRecord,
  type ImChannelKind,
  type ImSyncMode,
  type UpdateImBridgeSettingsPatch,
  type UpdateImChannelBindingPatch,
} from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildTaskParticipantKey,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  messageMentionsUser,
  OWNER_TASK_ID,
  USER_PARTICIPANT_KEY,
  type GroupChatService,
} from '@/modules/group-chat/index.js';
import {
  buildFeishuSystemInfoCard,
  buildFeishuWelcomeCard,
  buildOutboundFeishuCards,
  sanitizeInboundFeishuText,
} from '@/modules/im-bridge/feishu.cards.js';
import {
  createFeishuTransport,
  probeLarkCliAuthStatus,
  type FeishuBotInfo,
  type FeishuChatSummary,
  type FeishuInboundEvent,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
  type LarkCliAuthProbe,
} from '@/modules/im-bridge/feishu.transport.js';
import { resolveFridayDataPath } from '@/shared/index.js';
import type { GroupChannelSummary, GroupMessageRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type FeishuBridgePublicConfig = {
  platform: 'feishu';
  enabled: boolean;
  mode: FeishuBridgeMode;
  appId: string;
  hasAppSecret: boolean;
  appSecretMasked: string;
  ownerOpenId: string;
  ownerName: string;
  defaultSyncMode: ImSyncMode;
  p2pTargetChannelId: string;
  p2pChatId: string | null;
  updatedAt: string;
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
  state: FeishuBridgeConnectionState;
  status: FeishuBridgeConnectionStatus;
  connected: boolean;
  mode: FeishuBridgeMode;
  botName: string | null;
  botOpenId: string | null;
  ownerOpenId: string | null;
  ownerName: string | null;
  larkCliAvailable: boolean;
  larkCliBotReady: boolean;
  larkCliOwnerOpenId: string | null;
  larkCliOwnerName: string | null;
  detectedLarkCliReady: boolean;
  detectedOwnerOpenId: string | null;
  detectedOwnerName: string | null;
  lastConnectedAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
};

export type FeishuBridgeStatusResponse = {
  config: FeishuBridgePublicConfig;
  runtime: FeishuBridgeRuntime;
  bindings: ImChannelBindingRecord[];
};

export type FeishuConnectionTestInput = {
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
};

export type SyncChannelInput = {
  fridayChannelId: string;
  syncMode?: ImSyncMode;
  chatName?: string;
};

export type SyncChannelResult = {
  binding: ImChannelBindingRecord;
  created: boolean;
};

export type SyncAllProjectsResult = {
  synced: Array<{
    fridayChannelId: string;
    binding: ImChannelBindingRecord;
    created: boolean;
  }>;
  errors: Array<{
    fridayChannelId: string;
    title: string;
    error: string;
  }>;
};

export type CreateBindingServiceInput = {
  fridayChannelId: string;
  externalChatId: string;
  externalChatName?: string;
  fridayChannelTitle?: string;
  fridayChannelKind?: ImChannelKind;
  syncMode?: ImSyncMode;
  enabled?: boolean;
};

export type ImBridgeServiceDependencies = {
  groupChatService: GroupChatService;
  agentsService?: AgentsService;
  repository?: ImBridgeRepository;
  appRoot?: string;
  assetsDir?: string;
  transportFactory?: (options: {
    mode: FeishuBridgeMode;
    appId?: string;
    appSecret?: string;
  }) => FeishuTransport;
  probeLarkCli?: () => Promise<LarkCliAuthProbe>;
  /** Optional override for resolving the human user's display name (defaults to first active user's `userDisplayName` preference). */
  getUserDisplayName?: () => string | null | undefined;
};

const DIRECT_REPLY_WINDOW_MS = 10 * 60 * 1000;
const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

function maskSecret(secret: string): string {
  const clean = secret.trim();
  if (!clean) return '';
  if (clean.length <= 6) return '••••';
  return `${clean.slice(0, 3)}••••${clean.slice(-3)}`;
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
    defaultSyncMode: record.defaultSyncMode,
    p2pTargetChannelId: record.p2pTargetChannelId,
    p2pChatId: record.p2pChatId,
    updatedAt: record.updatedAt,
  };
}

function inferChannelKind(
  channelId: string,
  summaryKind?: string,
  hasProjectRef?: boolean,
): ImChannelKind {
  if (summaryKind === 'dm' || channelId.startsWith('dm:')) return 'dm';
  if (summaryKind === 'group' && channelId === MAIN_GROUP_CHANNEL_ID) return 'group';
  if (hasProjectRef || isProjectGroupChannelId(channelId)) return 'project';
  return channelId === MAIN_GROUP_CHANNEL_ID ? 'group' : 'project';
}

function parseLegacyProjectChannelId(
  channelId: string,
): { nodeId: string; projectId: string } | null {
  const trimmed = channelId.trim();
  if (!trimmed.startsWith('project:')) return null;
  const rest = trimmed.slice('project:'.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx <= 0 || sepIdx >= rest.length - 1) return null;
  const nodeId = rest.slice(0, sepIdx).trim();
  const projectId = rest.slice(sepIdx + 1).trim();
  if (!nodeId || !projectId) return null;
  return { nodeId, projectId };
}

export function formatCompactNodeLabel(
  nodeId?: string | null,
  nodeName?: string | null,
  platform?: string | null,
  selfPeerId?: string | null,
): string | null {
  const effectivePlatform = (
    platform?.trim()
    || (selfPeerId && nodeId?.trim() === selfPeerId.trim() ? process.platform : '')
  ).toLowerCase();
  if (effectivePlatform) {
    if (effectivePlatform === 'win32' || effectivePlatform === 'windows' || effectivePlatform === 'win') {
      return 'Win';
    }
    if (effectivePlatform === 'darwin' || effectivePlatform === 'macos' || effectivePlatform === 'mac') {
      return 'Mac';
    }
    if (effectivePlatform === 'linux') {
      return 'Linux';
    }
  }

  const combined = `${nodeId ?? ''} ${nodeName ?? ''}`.toLowerCase();
  if (/win|desktop-|windows/.test(combined)) return 'Win';
  if (/mac|darwin|macbook/.test(combined)) return 'Mac';
  if (/linux|ubuntu|debian|centos|arch/.test(combined)) return 'Linux';
  return nodeName?.trim() || null;
}

function stripProjectGroupSuffix(title: string): string {
  return title.replace(/\s*[·•-]\s*项目群\s*$/u, '').trim() || title.trim();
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
 * Bidirectional FRIDAY <-> Feishu IM bridge service managing dual-mode transports (`lark-cli` & SDK),
 * strict owner whitelist, loop-free SQLite deduplication, rich role-colored interactive cards,
 * image relay, P2P slash commands (`/dm`, `/sync`, `/status`), and one-click group mirroring.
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

  const resolveCanonicalChannelId = (fridayChannelId: string): string => {
    const cleanId = fridayChannelId.trim();
    if (!cleanId) return '';
    // Direct lookup handles `group`, `dm:...`, global immutable `project:<uuid>`, and non-migrated legacy IDs.
    if (groupChatService.repository.getChannelById(cleanId)) {
      return cleanId;
    }
    // If a caller still passes legacy `project:<nodeId>:<projectId>` after migration to `project:<uuid>`,
    // transparently resolve to the canonical immutable channel ID via `(project_node_id, project_id)`.
    const legacyRef = parseLegacyProjectChannelId(cleanId);
    if (legacyRef) {
      const migrated = groupChatService.repository.findProjectChannel?.(
        legacyRef.nodeId,
        legacyRef.projectId,
      );
      if (migrated?.id) {
        return migrated.id;
      }
    }
    return cleanId;
  };

  let activeTransport: FeishuTransport | null = null;
  let unsubscribeOutbound: (() => void) | null = null;
  let started = false;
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
  const inFlightExternalIds = new Set<string>();
  const lastUserMessageAtByChannel = new Map<string, number>();

  // Do NOT read SQLite during factory construction (`server/index.ts` constructs modules
  // before `initializeDatabase()` runs table migrations on fresh installs).
  const runtime: FeishuBridgeRuntime = {
    state: 'disconnected',
    status: 'disabled',
    connected: false,
    mode: 'lark-cli',
    botName: null,
    botOpenId: null,
    ownerOpenId: null,
    ownerName: null,
    larkCliAvailable: false,
    larkCliBotReady: false,
    larkCliOwnerOpenId: null,
    larkCliOwnerName: null,
    detectedLarkCliReady: false,
    detectedOwnerOpenId: null,
    detectedOwnerName: null,
    lastConnectedAt: null,
    lastEventAt: null,
    lastError: null,
  };

  const applyTransportStatus = (update: FeishuTransportStatusUpdate) => {
    runtime.status = update.status;
    runtime.state = mapConnectionState(update.status);
    runtime.connected = update.status === 'connected';
    if (update.status === 'connected') {
      runtime.lastConnectedAt = new Date().toISOString();
      runtime.lastError = null;
    } else if (update.error !== undefined) {
      runtime.lastError = update.error;
    }
  };

  const buildRuntimeSnapshot = (settings: ImBridgeSettingsRecord): FeishuBridgeRuntime => {
    const effectiveStatus: FeishuBridgeConnectionStatus = settings.enabled ? runtime.status : 'disabled';
    return {
      ...runtime,
      status: effectiveStatus,
      state: mapConnectionState(effectiveStatus),
      connected: effectiveStatus === 'connected',
      mode: settings.mode,
      ownerOpenId: settings.ownerOpenId.trim() || runtime.larkCliOwnerOpenId || null,
      ownerName: settings.ownerName.trim() || runtime.larkCliOwnerName || null,
    };
  };

  const refreshLarkCliProbe = async (): Promise<LarkCliAuthProbe | null> => {
    try {
      const probe = await probeLarkCli();
      runtime.larkCliAvailable = probe.installed;
      runtime.larkCliBotReady = probe.botReady;
      runtime.larkCliOwnerOpenId = probe.ownerOpenId;
      runtime.larkCliOwnerName = probe.ownerName;
      runtime.detectedLarkCliReady = probe.botReady;
      runtime.detectedOwnerOpenId = probe.ownerOpenId;
      runtime.detectedOwnerName = probe.ownerName;
      return probe;
    } catch {
      runtime.larkCliAvailable = false;
      runtime.larkCliBotReady = false;
      runtime.detectedLarkCliReady = false;
      return null;
    }
  };

  const buildEphemeralOrActiveTransport = (override?: FeishuConnectionTestInput): FeishuTransport => {
    if (!override && activeTransport) {
      return activeTransport;
    }
    const settings = repository.getSettings('feishu');
    const mode = override?.mode ?? settings.mode;
    const appId = override?.appId !== undefined ? override.appId : settings.appId;
    const appSecret =
      override?.appSecret !== undefined && override.appSecret.trim().length > 0
        ? override.appSecret
        : settings.appSecret;
    return transportFactory({ mode, appId, appSecret });
  };

  const ensureOwnerOpenId = async (transport: FeishuTransport): Promise<string> => {
    const settings = repository.getSettings('feishu');
    if (settings.ownerOpenId.trim()) {
      return settings.ownerOpenId.trim();
    }
    if (settings.mode === 'lark-cli') {
      const botInfo = await transport.getBotInfo().catch(() => null);
      const detectedOpenId = botInfo?.ownerOpenId?.trim() || runtime.detectedOwnerOpenId?.trim() || '';
      const detectedName = botInfo?.ownerName?.trim() || runtime.detectedOwnerName?.trim() || '';
      if (detectedOpenId) {
        repository.updateSettings({
          ownerOpenId: detectedOpenId,
          ...(detectedName && !settings.ownerName ? { ownerName: detectedName } : {}),
        });
        return detectedOpenId;
      }
    }
    return '';
  };

  type AgentLookupCandidate = {
    id: string;
    nodeId?: string | null;
    name?: string | null;
    role?: string | null;
    sessionId?: string | null;
    avatarPokemonId?: number | null;
  };
  const REMOTE_AGENTS_CACHE_TTL_MS = 15_000;
  let cachedRemoteAgents: { fetchedAt: number; agents: AgentLookupCandidate[] } | null = null;

  const findAgentMetadataForNode = async (lookup: {
    nodeId: string;
    agentId?: string | null;
    sessionId?: string | null;
  }): Promise<AgentLookupCandidate | null> => {
    if (!agentsService) return null;
    const selfPeerId = groupChatService.getNodeId();
    const targetNodeId = lookup.nodeId.trim() || selfPeerId;
    const cleanAgentId = lookup.agentId?.trim() || '';
    const cleanSessionLower = lookup.sessionId?.trim().toLowerCase() || '';
    if (!cleanAgentId && !cleanSessionLower) return null;

    const pickMatch = (candidates: AgentLookupCandidate[]) => {
      const nodeScoped = candidates.filter((a) => (a.nodeId?.trim() || selfPeerId) === targetNodeId);
      if (cleanAgentId) {
        const byId = nodeScoped.find((a) => a.id === cleanAgentId);
        if (byId) return byId;
      }
      if (cleanSessionLower) {
        const bySession = nodeScoped.find((a) => a.sessionId?.trim().toLowerCase() === cleanSessionLower);
        if (bySession) return bySession;
      }
      return null;
    };

    if (targetNodeId === selfPeerId) {
      try {
        const localAgents = agentsService.repository.listAgents({ includeArchived: true });
        return pickMatch(localAgents);
      } catch {
        return null;
      }
    }

    // Remote peer: read from local replicated mirror via `agentsService.listAgents({ scope: 'all' })`.
    const nowMs = Date.now();
    if (!cachedRemoteAgents || nowMs - cachedRemoteAgents.fetchedAt > REMOTE_AGENTS_CACHE_TTL_MS) {
      try {
        const aggregated = await agentsService.listAgents({ scope: 'all', includeArchived: true });
        cachedRemoteAgents = {
          fetchedAt: nowMs,
          agents: aggregated.agents.filter((a) => (a.nodeId?.trim() || selfPeerId) !== selfPeerId),
        };
      } catch {
        // Keep stale remote cache if available; never fall back to local agents for a remote peerId.
      }
    }
    return cachedRemoteAgents ? pickMatch(cachedRemoteAgents.agents) : null;
  };

  const resolveSenderMetadata = async (
    message: GroupMessageRecord,
  ): Promise<{
    displayName: string;
    roleLabel: string | null;
    memberRole: string | null;
    nodeTag: string | null;
  }> => {
    const selfPeerId = groupChatService.getNodeId();
    const nodeTag = formatCompactNodeLabel(message.nodeId, message.nodeName, null, selfPeerId);
    if (message.senderType === 'user') {
      const preferred = readPreferredUserDisplayName();
      const effectiveSettings = repository.getSettings('feishu');
      const displayName =
        preferred
        || effectiveSettings.ownerName?.trim()
        || message.senderName?.trim()
        || '我';
      return {
        displayName,
        roleLabel: null,
        memberRole: null,
        nodeTag: null,
      };
    }
    if (message.senderType === 'system' || message.kind === 'system_fallback') {
      return {
        displayName: message.senderName || '系统告警',
        roleLabel: '系统告警',
        memberRole: null,
        nodeTag,
      };
    }

    let displayName = message.senderName;
    let roleLabel: string | null = message.senderType === 'owner' ? '总控' : null;
    let memberRole: string | null = null;
    const messageNodeId = message.nodeId?.trim() || selfPeerId;
    const channel = groupChatService.repository.getChannelById(message.channelId);
    let matchedAgentId: string | null = message.agentId?.trim() || null;

    if (channel && (matchedAgentId || message.sessionId || message.taskId)) {
      const participant = channel.participants.find((p) => {
        if (p.kind === 'user') return false;
        const pNodeId = p.nodeId?.trim() || selfPeerId;
        if (pNodeId !== messageNodeId) return false;
        if (matchedAgentId && p.agentId?.trim() === matchedAgentId) {
          return true;
        }
        if (message.sessionId && p.sessionId?.trim().toLowerCase() === message.sessionId.trim().toLowerCase()) {
          return true;
        }
        if (!message.sessionId && message.taskId && p.agentId?.trim() === message.taskId.trim()) {
          return true;
        }
        return false;
      });
      if (participant) {
        if (participant.sessionLabel?.trim()) displayName = participant.sessionLabel.trim();
        else if (participant.label?.trim()) displayName = participant.label.trim();
        if (participant.memberRole) memberRole = participant.memberRole;
        if (participant.agentId?.trim()) matchedAgentId = participant.agentId.trim();
      }
    }

    if (agentsService && (message.sessionId || matchedAgentId || message.taskId)) {
      const matched = await findAgentMetadataForNode({
        nodeId: messageNodeId,
        agentId: matchedAgentId ?? (message.sessionId ? null : message.taskId),
        sessionId: message.sessionId,
      });
      if (matched) {
        displayName = matched.name || displayName;
        roleLabel = matched.role || roleLabel;
        if (!memberRole && channel && matched.id) {
          const byAgentId = channel.participants.find(
            (p) => p.kind !== 'user' && (p.nodeId?.trim() || selfPeerId) === messageNodeId && p.agentId?.trim() === matched.id,
          );
          if (byAgentId?.memberRole) {
            memberRole = byAgentId.memberRole;
          }
        }
      }
    }

    return { displayName, roleLabel, memberRole, nodeTag };
  };

  const shouldForwardMessage = (
    message: GroupMessageRecord,
    syncMode: ImSyncMode,
    previousUserMessageAt: number | undefined,
  ): boolean => {
    if (syncMode === 'all') {
      return true;
    }
    if (message.needsUserAttention) return true;
    if (message.kind === 'system_fallback' || message.senderType === 'system') return true;
    if (message.senderType === 'owner') return true;
    if (messageMentionsUser(message)) return true;
    if (
      message.senderType !== 'user'
      && previousUserMessageAt !== undefined
      && Date.now() - previousUserMessageAt <= DIRECT_REPLY_WINDOW_MS
    ) {
      return true;
    }
    return false;
  };

  const resolveLocalCoordinatorMentionId = (): string => {
    const selfPeerId = groupChatService.getNodeId();
    if (agentsService) {
      try {
        const localAgents = agentsService.repository.listAgents({ includeArchived: false });
        const coords = localAgents.filter((a) =>
          isCoordinatorAgentId(a.id, { role: a.role }),
        );
        const preferred = coords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high')) ?? coords[0];
        if (preferred?.id) {
          return buildAgentParticipantKey(selfPeerId, preferred.id);
        }
      } catch {
        // Fall back to canonical task key when `workbench_agents` is unavailable.
      }
    }
    return buildTaskParticipantKey(selfPeerId, OWNER_TASK_ID);
  };

  const eventMentionsFeishuBot = (event: FeishuInboundEvent): boolean => {
    if (!Array.isArray(event.mentions) || event.mentions.length === 0) return false;
    const botOpenId = runtime.botOpenId?.trim() || '';
    const botNameLower = runtime.botName?.trim().toLowerCase() || '';
    return event.mentions.some(
      (mention) =>
        (Boolean(botOpenId) && mention.openId === botOpenId)
        || (Boolean(botNameLower) && mention.name.trim().toLowerCase() === botNameLower)
        || !mention.name.trim(),
    );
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
    // `group-chat.service.ts` resolves every image artifact into `message.attachments`;
    // only fall back to raw `message.artifacts` when `attachments` has no image entries.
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

  const handleOutboundMessage = async (message: GroupMessageRecord): Promise<void> => {
    const previousUserAt = lastUserMessageAtByChannel.get(message.channelId);
    if (message.senderType === 'user') {
      lastUserMessageAtByChannel.set(message.channelId, Date.now());
    }

    const settings = repository.getSettings('feishu');
    const transport = activeTransport;
    if (!settings.enabled || !transport) {
      return;
    }

    // 100% loop guard: skip messages originating from Feishu inbound or already relayed out.
    if (
      inFlightInboundUids.has(message.msgUid)
      || repository.hasFridayMessage(message.msgUid, { platform: 'feishu' })
    ) {
      return;
    }

    const targets: Array<{ chatId: string; syncMode: ImSyncMode }> = [];
    const binding = repository.getBindingByFridayChannelId(message.channelId, 'feishu');
    if (binding && binding.enabled) {
      targets.push({ chatId: binding.externalChatId, syncMode: binding.syncMode });
    }
    const effectiveP2pTargetId = settings.p2pTargetChannelId
      ? resolveCanonicalChannelId(settings.p2pTargetChannelId)
      : '';
    if (
      (message.channelId === settings.p2pTargetChannelId
        || (effectiveP2pTargetId && message.channelId === effectiveP2pTargetId))
      && settings.p2pChatId
      && !targets.some((item) => item.chatId === settings.p2pChatId)
    ) {
      targets.push({ chatId: settings.p2pChatId, syncMode: settings.defaultSyncMode });
    }

    if (targets.length === 0) {
      return;
    }

    const eligibleTargets = targets.filter((target) =>
      shouldForwardMessage(message, target.syncMode, previousUserAt),
    );
    if (eligibleTargets.length === 0) {
      return;
    }

    const senderMeta = await resolveSenderMetadata(message);
    if (activeTransport !== transport) {
      return;
    }
    const cards = buildOutboundFeishuCards({
      message,
      senderDisplayName: senderMeta.displayName,
      roleLabel: senderMeta.roleLabel,
      memberRole: senderMeta.memberRole,
      nodeTag: senderMeta.nodeTag,
    });
    const imageFiles = collectOutboundImageFiles(message);

    for (const target of eligibleTargets) {
      if (activeTransport !== transport) {
        return;
      }
      try {
        for (const card of cards) {
          const sent = await transport.sendCard(target.chatId, card);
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
            const sentImg = await transport.sendImage(target.chatId, buffer, path.basename(imagePath));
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
        console.error('[ImBridge] Failed to forward outbound message to Feishu:', error);
      }
    }
  };

  const loadPokemonAvatarBuffer = async (pokemonId: number | null | undefined): Promise<Buffer | undefined> => {
    if (!pokemonId || !Number.isInteger(pokemonId) || pokemonId < 1 || pokemonId > 1025) {
      return undefined;
    }
    const appRoot = deps.appRoot ?? process.cwd();
    const candidatePath = path.join(appRoot, 'public', 'avatars', 'pokemon', `${pokemonId}.png`);
    try {
      return await fs.readFile(candidatePath);
    } catch {
      return undefined;
    }
  };

  const resolveChannelMetadata = async (
    fridayChannelId: string,
  ): Promise<{
    title: string;
    kind: ImChannelKind;
    defaultChatName: string;
    avatarPokemonId: number | null;
  }> => {
    const cleanId = resolveCanonicalChannelId(fridayChannelId);
    const summaries = groupChatService.listChannels().channels;
    const matchedSummary: GroupChannelSummary | undefined = summaries.find((c) => c.id === cleanId);
    const channelRecord = groupChatService.repository.getChannelById(cleanId);
    const hasProjectRef = Boolean(matchedSummary?.projectId || channelRecord?.projectId);
    const kind = inferChannelKind(cleanId, matchedSummary?.kind ?? channelRecord?.kind, hasProjectRef);

    if (kind === 'group') {
      return {
        title: matchedSummary?.title || channelRecord?.title || '工作总群',
        kind: 'group',
        defaultChatName: 'FRIDAY · 总工作群',
        avatarPokemonId: 493,
      };
    }

    if (kind === 'dm') {
      const participants = matchedSummary?.participants ?? channelRecord?.participants ?? [];
      const peer = participants.find((p) => p.key !== USER_PARTICIPANT_KEY && p.kind !== 'user');
      let peerName = peer?.sessionLabel?.trim() || peer?.label?.trim() || matchedSummary?.title || cleanId;
      let avatarPokemonId: number | null = peer?.avatarPokemonId ?? null;

      if (agentsService && peer) {
        const peerNodeId = peer.nodeId?.trim() || groupChatService.getNodeId();
        const found = await findAgentMetadataForNode({
          nodeId: peerNodeId,
          agentId: peer.agentId,
          sessionId: peer.sessionId,
        });
        if (found) {
          peerName = found.name || peerName;
          avatarPokemonId = found.avatarPokemonId ?? avatarPokemonId;
        }
      }

      return {
        title: peerName,
        kind: 'dm',
        defaultChatName: peerName,
        avatarPokemonId,
      };
    }

    const rawTitle = matchedSummary?.title || channelRecord?.title || cleanId;
    const cleanProjectName = stripProjectGroupSuffix(rawTitle);
    return {
      title: rawTitle,
      kind: 'project',
      defaultChatName: cleanProjectName,
      avatarPokemonId: null,
    };
  };

  const isAgentToAgentOversightDmId = (channelId: string): boolean => {
    const trimmed = channelId.trim();
    const parsed = parseCanonicalDmChannelId(trimmed);
    if (parsed) {
      return parsed[0] !== USER_GLOBAL_ID && parsed[1] !== USER_GLOBAL_ID;
    }
    const record = groupChatService.repository.getChannelById(trimmed);
    if (!record || record.kind !== 'dm') return false;
    const hasHuman = record.participants.some((p) => p.kind === 'user' || p.key === USER_GLOBAL_ID);
    return !hasHuman && record.participants.length >= 2;
  };

  const syncChannel = async (input: SyncChannelInput): Promise<SyncChannelResult> => {
    const fridayChannelId = resolveCanonicalChannelId(input.fridayChannelId?.trim() || '');
    if (!fridayChannelId) {
      throw new AppError('fridayChannelId is required', { code: 'INVALID_CHANNEL_ID', statusCode: 400 });
    }
    if (isAgentToAgentOversightDmId(fridayChannelId)) {
      throw new AppError(
        `Cannot sync agent-to-agent oversight DM channel "${fridayChannelId}" to Feishu.`,
        {
          code: 'CHANNEL_READ_ONLY_OVERSIGHT',
          statusCode: 403,
        },
      );
    }

    const settings = repository.getSettings('feishu');
    const requestedSyncMode = input.syncMode ?? settings.defaultSyncMode;
    const existing = repository.getBindingByFridayChannelId(fridayChannelId, 'feishu');
    if (existing) {
      const updated =
        input.syncMode && input.syncMode !== existing.syncMode
          ? (repository.updateBinding(existing.id, { syncMode: input.syncMode }) ?? existing)
          : existing;
      return { binding: updated, created: false };
    }

    const transport = buildEphemeralOrActiveTransport();
    const ownerOpenId = await ensureOwnerOpenId(transport);
    if (!ownerOpenId) {
      throw new AppError(
        '尚未识别到老板的飞书 open_id，请先在设置页点击「测试连接」或填写老板 open_id 后再一键建群',
        { code: 'OWNER_OPEN_ID_REQUIRED', statusCode: 400 },
      );
    }

    const meta = await resolveChannelMetadata(fridayChannelId);
    const chatName = input.chatName?.trim() || meta.defaultChatName;
    const avatarBuffer = await loadPokemonAvatarBuffer(meta.avatarPokemonId);

    const createdChat = await transport.createChat({
      name: chatName,
      userOpenIds: [ownerOpenId],
      description: `FRIDAY ${meta.kind === 'dm' ? '单聊镜像' : '频道镜像'} (${fridayChannelId})`,
      avatarBuffer,
    });

    const binding = repository.createBinding({
      platform: 'feishu',
      fridayChannelId,
      fridayChannelTitle: meta.title,
      fridayChannelKind: meta.kind,
      externalChatId: createdChat.chatId,
      externalChatName: createdChat.name,
      syncMode: requestedSyncMode,
      enabled: true,
    });

    try {
      const welcomeCard = buildFeishuWelcomeCard({
        chatName: createdChat.name,
        fridayChannelId,
        fridayChannelKind: meta.kind,
        syncMode: binding.syncMode,
      });
      await transport.sendCard(createdChat.chatId, welcomeCard);
    } catch (error) {
      console.warn('[ImBridge] Welcome card send failed (binding kept):', error);
    }

    return { binding, created: true };
  };

  const syncAllProjects = async (options?: { syncMode?: ImSyncMode }): Promise<SyncAllProjectsResult> => {
    const activeLocal = await groupChatService.listActiveLocalProjectChannels();
    const listedChannels = groupChatService.listChannels().channels.filter(
      (ch) => isProjectGroupChannelId(ch.id) || Boolean(ch.projectId),
    );

    const projectMap = new Map<string, string>();
    for (const ch of activeLocal) {
      projectMap.set(ch.id, ch.title || ch.id);
    }
    for (const ch of listedChannels) {
      if (!projectMap.has(ch.id)) {
        projectMap.set(ch.id, ch.title || ch.id);
      }
    }

    const synced: SyncAllProjectsResult['synced'] = [];
    const errors: SyncAllProjectsResult['errors'] = [];

    for (const [channelId, title] of projectMap.entries()) {
      try {
        const result = await syncChannel({
          fridayChannelId: channelId,
          syncMode: options?.syncMode,
        });
        synced.push({
          fridayChannelId: channelId,
          binding: result.binding,
          created: result.created,
        });
      } catch (error) {
        errors.push({
          fridayChannelId: channelId,
          title,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { synced, errors };
  };

  const handleP2pSlashCommand = async (
    chatId: string,
    text: string,
    transport: FeishuTransport,
  ): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return false;

    const dmMatch = trimmed.match(/^\/(?:dm|私聊)(?:\s+(.+))?$/i);
    if (dmMatch) {
      const query = dmMatch[1]?.trim() || '';
      if (!query) {
        await transport.sendCard(
          chatId,
          buildFeishuSystemInfoCard({
            title: 'FRIDAY · 发起单聊用法',
            markdown: '请输入成员名称，例如：`/私聊 运营 1 号` 或 `/dm 工程 2 号`。',
          }),
        );
        return true;
      }

      const queryLower = query.toLowerCase();
      let matchedTarget:
        | {
            agentId?: string;
            taskId?: string;
            nodeId?: string;
            sessionId?: string;
            name: string;
          }
        | null = null;

      if (agentsService) {
        try {
          const allAgents = await agentsService.listAgents({ scope: 'all', includeArchived: false });
          const exact = allAgents.agents.find(
            (a) => a.name.trim().toLowerCase() === queryLower || a.id.trim().toLowerCase() === queryLower,
          );
          const partial = exact
            ?? allAgents.agents.find(
              (a) => a.name.toLowerCase().includes(queryLower) || a.id.toLowerCase().includes(queryLower),
            );
          if (partial) {
            matchedTarget = {
              agentId: partial.id,
              nodeId: partial.nodeId,
              sessionId: partial.sessionId ?? undefined,
              name: partial.name,
            };
          }
        } catch {
          // Fall back to group members lookup below.
        }
      }

      if (!matchedTarget) {
        const membersRes = await groupChatService.listMembers({ scope: 'all' });
        const member = membersRes.members.find(
          (m) =>
            m.sessionLabel?.trim().toLowerCase() === queryLower
            || m.taskTitle?.trim().toLowerCase() === queryLower
            || m.taskId.trim().toLowerCase() === queryLower
            || (m.sessionLabel ?? '').toLowerCase().includes(queryLower),
        );
        if (member) {
          matchedTarget = {
            taskId: member.taskId,
            nodeId: member.nodeId,
            sessionId: member.sessionId ?? undefined,
            name: member.sessionLabel || member.taskTitle || member.taskId,
          };
        }
      }

      if (!matchedTarget) {
        await transport.sendCard(
          chatId,
          buildFeishuSystemInfoCard({
            title: '未找到对应成员',
            markdown: `在 Mac + Windows 在职人员中没有找到「**${query}**」，请确认名字或发送 \`/status\` 查看在线成员列表。`,
            template: 'orange',
          }),
        );
        return true;
      }

      const dmResult = await groupChatService.ensureDmChannel({
        toAgentId: matchedTarget.agentId,
        toTaskId: matchedTarget.taskId,
        toNodeId: matchedTarget.nodeId,
        toSessionId: matchedTarget.sessionId,
      });
      const synced = await syncChannel({
        fridayChannelId: dmResult.channel.id,
        chatName: matchedTarget.name,
      });

      await transport.sendCard(
        chatId,
        buildFeishuSystemInfoCard({
          title: `已同步单聊 · ${matchedTarget.name}`,
          markdown: synced.created
            ? `已在飞书为你创建与 **${matchedTarget.name}** 的专属两人群（\`${synced.binding.externalChatName}\`），现在可以直接点进该群聊天，记录与电脑端 FRIDAY 实时双向同步。`
            : `你与 **${matchedTarget.name}** 的飞书单聊群（\`${synced.binding.externalChatName}\`）已经绑定好了，直接点进该群发送消息即可。`,
          template: 'green',
        }),
      );
      return true;
    }

    if (/^\/(?:sync|同步项目)\s*$/i.test(trimmed)) {
      const result = await syncAllProjects();
      const createdCount = result.synced.filter((item) => item.created).length;
      const existingCount = result.synced.length - createdCount;
      const lines = [
        `共处理 **${result.synced.length + result.errors.length}** 个活跃项目群：`,
        `- 新建飞书群：**${createdCount}** 个`,
        `- 已有绑定：**${existingCount}** 个`,
        ...(result.errors.length > 0
          ? [
              `- 失败：**${result.errors.length}** 个`,
              ...result.errors.map((e) => `  - ${e.title}: ${e.error}`),
            ]
          : []),
      ];
      await transport.sendCard(
        chatId,
        buildFeishuSystemInfoCard({
          title: 'FRIDAY · 活跃项目群同步结果',
          markdown: lines.join('\n'),
          template: result.errors.length > 0 ? 'orange' : 'green',
        }),
      );
      return true;
    }

    if (/^\/(?:status|状态)\s*$/i.test(trimmed)) {
      const membersRes = await groupChatService.listMembers({ scope: 'all' });
      const busyMembers = membersRes.members.filter((m) => m.alive && m.busy);
      const onlineMembers = membersRes.members.filter((m) => m.alive && !m.busy);
      const selfPeerId = groupChatService.getNodeId();
      const formatMember = (m: (typeof membersRes.members)[number]) =>
        `${m.sessionLabel || m.taskTitle || m.taskId}（${formatCompactNodeLabel(m.nodeId, m.nodeName, null, selfPeerId) || m.nodeId}）`;

      const nodeSummary = membersRes.nodes
        .map((n) => `- **${n.nodeName || n.nodeId}**：${n.reachable ? '🟢 在线' : '🔴 离线'}`)
        .join('\n');

      const sections = [
        `### 节点状态\n${nodeSummary || '- 本机在线'}`,
        `### 干活中（${busyMembers.length}）\n${busyMembers.length > 0 ? busyMembers.map((m) => `- ⚡ ${formatMember(m)}`).join('\n') : '- 暂无'}`,
        `### 在线待命（${onlineMembers.length}）\n${onlineMembers.length > 0 ? onlineMembers.slice(0, 15).map((m) => `- 🟢 ${formatMember(m)}`).join('\n') : '- 暂无'}`,
        `当前已绑定飞书频道：**${repository.listBindings('feishu').filter((b) => b.enabled).length}** 个`,
      ];

      await transport.sendCard(
        chatId,
        buildFeishuSystemInfoCard({
          title: 'FRIDAY · 双机实时状态',
          markdown: sections.join('\n\n'),
          template: 'blue',
        }),
      );
      return true;
    }

    return false;
  };

  const handleInboundEvent = async (event: FeishuInboundEvent): Promise<void> => {
    runtime.lastEventAt = new Date().toISOString();
    const settings = repository.getSettings('feishu');
    if (!settings.enabled) return;

    // Strict security whitelist: ONLY accept messages from the configured human owner open_id.
    const ownerOpenId = settings.ownerOpenId.trim();
    if (event.senderType !== 'user' || !ownerOpenId || event.senderOpenId !== ownerOpenId) {
      return;
    }

    if (
      inFlightExternalIds.has(event.messageId)
      || repository.hasExternalMessage(event.messageId, 'feishu')
    ) {
      return;
    }
    inFlightExternalIds.add(event.messageId);

    try {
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

      if (event.chatType === 'p2p') {
        if (settings.p2pChatId !== event.chatId) {
          repository.updateSettings({ p2pChatId: event.chatId });
        }

        if (cleanedText.startsWith('/')) {
          const handled = await handleP2pSlashCommand(event.chatId, cleanedText, transport);
          if (handled) {
            repository.recordMessageMap({
              platform: 'feishu',
              fridayMsgUid: `cmd:${event.messageId}`,
              externalMsgId: event.messageId,
              direction: 'in',
            });
            return;
          }
        }

        const content = cleanedText || (downloadedPaths.length > 0 ? '[飞书图片]' : '');
        if (!content) return;

        const targetChannelId =
          resolveCanonicalChannelId(settings.p2pTargetChannelId || MAIN_GROUP_CHANNEL_ID)
          || MAIN_GROUP_CHANNEL_ID;
        const p2pMentions = targetChannelId === MAIN_GROUP_CHANNEL_ID
          ? [resolveLocalCoordinatorMentionId()]
          : undefined;
        const fridayMsgUid = crypto.randomUUID();
        inFlightInboundUids.add(fridayMsgUid);
        try {
          await groupChatService.sendMessage({
            msgUid: fridayMsgUid,
            channelId: targetChannelId,
            senderType: 'user',
            senderName: resolveUserDisplayName(settings),
            content,
            ...(p2pMentions ? { mentions: p2pMentions } : {}),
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
        return;
      }

      // Group message: look up bound FRIDAY channel.
      const binding = repository.getBindingByExternalChatId(event.chatId, 'feishu');
      if (!binding || !binding.enabled) {
        return;
      }

      const content = cleanedText || (downloadedPaths.length > 0 ? '[飞书图片]' : '');
      if (!content) return;

      const groupMentions =
        binding.fridayChannelId === MAIN_GROUP_CHANNEL_ID && eventMentionsFeishuBot(event)
          ? [resolveLocalCoordinatorMentionId()]
          : undefined;
      const fridayMsgUid = crypto.randomUUID();
      inFlightInboundUids.add(fridayMsgUid);
      try {
        await groupChatService.sendMessage({
          msgUid: fridayMsgUid,
          channelId: binding.fridayChannelId,
          senderType: 'user',
          senderName: resolveUserDisplayName(settings),
          content,
          ...(groupMentions ? { mentions: groupMentions } : {}),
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
      runtime.detectedLarkCliReady = botInfo.larkCliReady;
    }
    if (botInfo.ownerOpenId) {
      runtime.larkCliOwnerOpenId = botInfo.ownerOpenId;
      runtime.detectedOwnerOpenId = botInfo.ownerOpenId;
    }
    if (botInfo.ownerName) {
      runtime.larkCliOwnerName = botInfo.ownerName;
      runtime.detectedOwnerName = botInfo.ownerName;
    }

    // Auto-populate detected owner OpenID/name on first lark-cli enable if unset.
    if (settings.mode === 'lark-cli' && !settings.ownerOpenId && botInfo.ownerOpenId) {
      repository.updateSettings({
        ownerOpenId: botInfo.ownerOpenId,
        ...(botInfo.ownerName && !settings.ownerName ? { ownerName: botInfo.ownerName } : {}),
      });
    }

    unsubscribeOutbound = groupChatService.onMessageCreated((message) => {
      void handleOutboundMessage(message).catch((error) => {
        console.error('[ImBridge] Outbound listener error:', error);
      });
    });

    try {
      await transport.start(
        (event) => handleInboundEvent(event),
        (statusUpdate) => applyTransportStatus(statusUpdate),
      );
      started = true;
      if (runtime.status === 'connecting') {
        applyTransportStatus({ status: 'connected', error: null });
      }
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
    const settings = repository.getSettings('feishu');
    runtime.mode = settings.mode;
    if (!settings.enabled) {
      runtime.status = 'disabled';
      runtime.state = 'disconnected';
      runtime.connected = false;
    }
    await refreshLarkCliProbe();
    return {
      config: toPublicConfig(settings),
      runtime: buildRuntimeSnapshot(settings),
      bindings: repository.listBindings('feishu'),
    };
  };

  const updateConfig = async (
    patch: UpdateImBridgeSettingsPatch,
  ): Promise<{ config: FeishuBridgePublicConfig; runtime: FeishuBridgeRuntime }> => {
    const effectivePatch: UpdateImBridgeSettingsPatch = { ...patch };
    if (effectivePatch.p2pTargetChannelId !== undefined) {
      const targetId = resolveCanonicalChannelId(effectivePatch.p2pTargetChannelId.trim());
      if (targetId && isAgentToAgentOversightDmId(targetId)) {
        throw new AppError(
          `Cannot bind agent-to-agent oversight DM channel "${targetId}" to Feishu P2P bridge.`,
          {
            code: 'CHANNEL_READ_ONLY_OVERSIGHT',
            statusCode: 403,
          },
        );
      }
    }
    // Preserve existing stored appSecret when caller leaves it empty or omits it.
    if (effectivePatch.appSecret !== undefined && effectivePatch.appSecret.trim() === '') {
      delete effectivePatch.appSecret;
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

    const latest = repository.getSettings('feishu');
    return {
      config: toPublicConfig(latest),
      runtime: buildRuntimeSnapshot(latest),
    };
  };

  const testConnection = async (input?: FeishuConnectionTestInput): Promise<FeishuBotInfo> => {
    const transport = buildEphemeralOrActiveTransport(input);
    const info = await transport.getBotInfo();
    if (info.reachable) {
      if (info.botName) runtime.botName = info.botName;
      if (info.botOpenId) runtime.botOpenId = info.botOpenId;
      if (info.ownerOpenId) {
        runtime.larkCliOwnerOpenId = info.ownerOpenId;
        runtime.detectedOwnerOpenId = info.ownerOpenId;
      }
      if (info.ownerName) {
        runtime.larkCliOwnerName = info.ownerName;
        runtime.detectedOwnerName = info.ownerName;
      }
      if (info.larkCliReady !== undefined) {
        runtime.larkCliAvailable = true;
        runtime.larkCliBotReady = info.larkCliReady;
        runtime.detectedLarkCliReady = info.larkCliReady;
      }
    }
    return info;
  };

  const listChats = async (): Promise<FeishuChatSummary[]> => {
    const transport = buildEphemeralOrActiveTransport();
    return transport.listChats();
  };

  const createBinding = async (input: CreateBindingServiceInput): Promise<ImChannelBindingRecord> => {
    const fridayChannelId = resolveCanonicalChannelId(input.fridayChannelId?.trim() || '');
    const externalChatId = input.externalChatId?.trim() || '';
    if (!fridayChannelId || !externalChatId) {
      throw new AppError('fridayChannelId and externalChatId are required', {
        code: 'INVALID_BINDING_INPUT',
        statusCode: 400,
      });
    }
    if (isAgentToAgentOversightDmId(fridayChannelId)) {
      throw new AppError(
        `Cannot bind agent-to-agent oversight DM channel "${fridayChannelId}" to Feishu.`,
        {
          code: 'CHANNEL_READ_ONLY_OVERSIGHT',
          statusCode: 403,
        },
      );
    }

    if (repository.getBindingByFridayChannelId(fridayChannelId, 'feishu')) {
      throw new AppError(`Channel "${fridayChannelId}" is already bound to a Feishu chat`, {
        code: 'CHANNEL_ALREADY_BOUND',
        statusCode: 409,
      });
    }
    if (repository.getBindingByExternalChatId(externalChatId, 'feishu')) {
      throw new AppError(`Feishu chat "${externalChatId}" is already bound to another FRIDAY channel`, {
        code: 'EXTERNAL_CHAT_ALREADY_BOUND',
        statusCode: 409,
      });
    }

    const meta = await resolveChannelMetadata(fridayChannelId);
    const settings = repository.getSettings('feishu');

    return repository.createBinding({
      platform: 'feishu',
      fridayChannelId,
      fridayChannelTitle: input.fridayChannelTitle?.trim() || meta.title,
      fridayChannelKind: input.fridayChannelKind ?? meta.kind,
      externalChatId,
      externalChatName: input.externalChatName?.trim() || externalChatId,
      syncMode: input.syncMode ?? settings.defaultSyncMode,
      enabled: input.enabled ?? true,
    });
  };

  const updateBinding = (
    id: number,
    patch: UpdateImChannelBindingPatch,
  ): ImChannelBindingRecord => {
    const updated = repository.updateBinding(id, patch);
    if (!updated) {
      throw new AppError(`Binding ${id} not found`, {
        code: 'BINDING_NOT_FOUND',
        statusCode: 404,
      });
    }
    return updated;
  };

  const deleteBinding = (id: number): boolean => {
    const deleted = repository.deleteBinding(id);
    if (!deleted) {
      throw new AppError(`Binding ${id} not found`, {
        code: 'BINDING_NOT_FOUND',
        statusCode: 404,
      });
    }
    return true;
  };

  const startIfEnabled = async (): Promise<void> => {
    const settings = repository.getSettings('feishu');
    if (settings.enabled) {
      await start();
    } else {
      await refreshLarkCliProbe();
    }
  };

  return {
    repository,
    start,
    startIfEnabled,
    stop,
    getStatus,
    updateConfig,
    testConnection,
    listChats,
    createBinding,
    updateBinding,
    deleteBinding,
    syncChannel,
    syncAllProjects,
    /** Exposed for unit tests to simulate inbound/outbound delivery deterministically. */
    handleInboundEvent,
    handleOutboundMessage,
  };
}

export type ImBridgeService = ReturnType<typeof createImBridgeService>;
