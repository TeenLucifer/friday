import type { WebSocket } from 'ws';

import {
  isAgentToAgentDmParticipants,
  isDmWriteBlockedByOfflinePeer,
  resolveDmCounterpartPeerId,
  type DmPolicyParticipant,
} from '@/modules/group-chat/dm-routing-policy.js';
import {
  getDefaultGroupAssetsDir,
  GROUP_IMAGE_MIME_BY_EXT,
  ingestSyncedAttachmentsToHubAssets,
  ingestSyncedAttachmentsToLocalAssets,
  isSupportedGroupImagePath,
  MAX_GROUP_IMAGE_ATTACHMENT_BYTES,
  readAttachmentBlobsForSync,
  resolveGroupMessageAttachments,
  type GroupAttachmentSyncBlob,
  type IngestSyncedAttachmentsOptions,
  type IngestSyncedAttachmentsResult,
  type ResolveGroupAttachmentsOptions,
} from '@/modules/group-chat/group-chat.attachments.js';
import {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOffboardingPrompt,
  buildProjectOnboardingPrompt,
  createGroupChatCoordinator,
  DEFAULT_MAX_AGENT_DM_HOPS,
  formatWakeupMessageTime,
  isAgentToAgentDm,
  isSameParticipantNode,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  resolveDmWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  type DmWakeTarget,
  type GroupChatCoordinator,
  type GroupChatCoordinatorDependencies,
  type OwnerWakeupResult,
  type ProjectOffboardingWakeupInput,
  type ProjectOffboardingWakeupResult,
  type ProjectOnboardingWakeupInput,
  type ProjectOnboardingWakeupResult,
} from '@/modules/group-chat/group-chat.coordinator.js';
import {
  createGroupChatMcpRouter,
  createGroupChatMcpServer,
} from '@/modules/group-chat/group-chat.mcp.js';
import {
  AGENTS_MCP_SERVER_NAME,
  GROUP_MCP_SERVER_NAME,
  LEGACY_WORKBENCH_MCP_SERVER_NAMES,
  registerGeminiMcp,
  registerGeminiWorkbenchMcps,
  registerGroupChatMcpForLocalClients,
  registerWorkbenchMcpsForLocalClients,
  removeCodexMcpServersToml,
  removeJsonMcpServerEntries,
  resolveMcpStdioBridgeScriptPath,
  TASKS_MCP_SERVER_NAME,
  unregisterLegacyWorkbenchMcpsForLocalClients,
  upsertCodexMcpServerToml,
  upsertJsonMcpConfigFile,
  type LegacyMcpCleanupOutcome,
  type McpClientRegistrationOutcome,
  type McpClientTarget,
  type RegisterLocalMcpOptions,
  type UnregisterLegacyMcpOptions,
} from '@/modules/group-chat/group-chat.mcp-registrar.js';
import { createGroupChatRouter, type GroupChatRouterOptions } from '@/modules/group-chat/group-chat.routes.js';
import {
  buildRemoteGroupSyncWsUrl,
  createGroupChatSyncManager,
  GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
  GROUP_SYNC_CAPABILITY_SYNC_V3,
  type GroupChatSyncManager,
  type GroupChatSyncManagerDependencies,
  type GroupSyncSocketFactory,
  type GroupSyncStatusSnapshot,
} from '@/modules/group-chat/group-chat.sync.js';
import {
  buildAgentParticipantKey,
  buildDmChannelId,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  createGlobalProjectChannelId,
  createGroupChatService,
  DEFAULT_USER_DISPLAY_NAME,
  evaluateUserNotificationReason,
  formatOwnerSessionDisplayName,
  isAllMentionToken,
  isCoordinatorAgentId,
  isMainGroupNodeOwnedLocally,
  isProjectGroupChannelId,
  isValidStructuredMention,
  MAIN_GROUP_CHANNEL_ID,
  messageMentionsLocalOwner,
  messageMentionsUser,
  OWNER_DISPLAY_NAME,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseStructuredMention,
  resolveProjectChannelRef,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
  validateAndNormalizeMentions,
  type ClientVisibilityState,
  type DmTargetInput,
  type EnsureDmChannelInput,
  type EnsureProjectGroupChannelInput,
  type EnsureProjectGroupChannelMember,
  type GroupChatService,
  type GroupChatServiceDependencies,
  type GroupMessageOriginMeta,
  type GroupWebSocketLike,
  type ListGroupMembersOptions,
  type LocalGroupMembersSnapshot,
  type ParsedStructuredMention,
  type RemoteMembersQuerier,
  type RemoteNodeMembersQueryOutcome,
  type SendGroupMessageInput,
  type SyncProjectGroupChannelInput,
} from '@/modules/group-chat/group-chat.service.js';
import { deriveNodeDisplayName, type NodesService } from '@/modules/nodes/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import type { TasksService } from '@/modules/tasks/index.js';

export {
  AGENTS_MCP_SERVER_NAME,
  buildAgentParticipantKey,
  buildDmChannelId,
  buildDmWakeupPrompt,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOffboardingPrompt,
  buildProjectOnboardingPrompt,
  buildRemoteGroupSyncWsUrl,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  createGlobalProjectChannelId,
  createGroupChatCoordinator,
  createGroupChatMcpRouter,
  createGroupChatMcpServer,
  createGroupChatRouter,
  createGroupChatService,
  createGroupChatSyncManager,
  DEFAULT_MAX_AGENT_DM_HOPS,
  DEFAULT_USER_DISPLAY_NAME,
  evaluateUserNotificationReason,
  formatOwnerSessionDisplayName,
  formatWakeupMessageTime,
  getDefaultGroupAssetsDir,
  GROUP_IMAGE_MIME_BY_EXT,
  GROUP_MCP_SERVER_NAME,
  GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
  GROUP_SYNC_CAPABILITY_SYNC_V3,
  ingestSyncedAttachmentsToHubAssets,
  ingestSyncedAttachmentsToLocalAssets,
  isAgentToAgentDm,
  isAgentToAgentDmParticipants,
  isAllMentionToken,
  isCoordinatorAgentId,
  isDmWriteBlockedByOfflinePeer,
  isMainGroupNodeOwnedLocally,
  isProjectGroupChannelId,
  isSameParticipantNode,
  isSupportedGroupImagePath,
  isValidStructuredMention,
  LEGACY_WORKBENCH_MCP_SERVER_NAMES,
  MAIN_GROUP_CHANNEL_ID,
  MAX_GROUP_IMAGE_ATTACHMENT_BYTES,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  messageMentionsLocalOwner,
  messageMentionsUser,
  OWNER_DISPLAY_NAME,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseStructuredMention,
  readAttachmentBlobsForSync,
  registerGeminiMcp,
  registerGeminiWorkbenchMcps,
  registerGroupChatMcpForLocalClients,
  registerWorkbenchMcpsForLocalClients,
  removeCodexMcpServersToml,
  removeJsonMcpServerEntries,
  resolveDmCounterpartPeerId,
  resolveDmWakeTargets,
  resolveGroupMessageAttachments,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveMcpStdioBridgeScriptPath,
  resolveProjectChannelRef,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  TASKS_MCP_SERVER_NAME,
  unregisterLegacyWorkbenchMcpsForLocalClients,
  upsertCodexMcpServerToml,
  upsertJsonMcpConfigFile,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
  validateAndNormalizeMentions,
};

export type {
  ClientVisibilityState,
  DmPolicyParticipant,
  DmTargetInput,
  DmWakeTarget,
  EnsureDmChannelInput,
  EnsureProjectGroupChannelInput,
  EnsureProjectGroupChannelMember,
  GroupAttachmentSyncBlob,
  GroupChatCoordinator,
  GroupChatCoordinatorDependencies,
  GroupChatRouterOptions,
  GroupChatService,
  GroupChatServiceDependencies,
  GroupChatSyncManager,
  GroupChatSyncManagerDependencies,
  GroupMessageOriginMeta,
  GroupSyncSocketFactory,
  GroupSyncStatusSnapshot,
  GroupWebSocketLike,
  IngestSyncedAttachmentsOptions,
  IngestSyncedAttachmentsResult,
  LegacyMcpCleanupOutcome,
  ListGroupMembersOptions,
  LocalGroupMembersSnapshot,
  McpClientRegistrationOutcome,
  McpClientTarget,
  OwnerWakeupResult,
  ParsedStructuredMention,
  ProjectOffboardingWakeupInput,
  ProjectOffboardingWakeupResult,
  ProjectOnboardingWakeupInput,
  ProjectOnboardingWakeupResult,
  RegisterLocalMcpOptions,
  RemoteMembersQuerier,
  RemoteNodeMembersQueryOutcome,
  ResolveGroupAttachmentsOptions,
  SendGroupMessageInput,
  SyncProjectGroupChannelInput,
  UnregisterLegacyMcpOptions,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/mcp/group`,
 * `/api/group`, `/ws/group`, `/ws/group-sync`, and start the coordinator & v3.0.0 sync manager.
 */
export function createGroupChatModule(options: {
  workbenchRoot: string;
  tasksService: TasksService;
  syncService: SyncService;
  nodesService?: NodesService;
  serverPort?: number;
  resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
}) {
  const service = createGroupChatService({
    tasksService: options.tasksService,
    syncService: options.syncService,
    workbenchRoot: options.workbenchRoot,
    getNodeId: () => options.nodesService?.getSelfId() ?? options.syncService.getSelfPeerId(),
    getRemoteNodeById: (nodeId) => options.nodesService?.getStoredNodeById(nodeId),
    listRemoteNodes: () => options.nodesService?.listStoredRemoteNodes() ?? [],
    isPeerOnline: (peerId) =>
      options.nodesService?.isPeerReachable?.(peerId)
      ?? options.nodesService?.isPeerOnline(peerId)
      ?? true,
    resolveRemoteNodeName: (nodeId) => {
      const node = options.nodesService?.getStoredNodeById(nodeId);
      return node ? deriveNodeDisplayName(node.name, node.url, node.remoteHostname) : null;
    },
  });
  const coordinator = createGroupChatCoordinator({
    workbenchRoot: options.workbenchRoot,
    groupChatService: service,
    tasksService: options.tasksService,
    syncService: options.syncService,
    resolveProviderSessionId: options.resolveProviderSessionId,
  });
  const syncManager = createGroupChatSyncManager({
    groupChatService: service,
    syncService: options.syncService,
    nodesService: options.nodesService,
    onProjectOnboardingWakeup: (payload) =>
      coordinator.wakeAgentForProjectOnboarding(payload).then(() => undefined),
    onProjectOffboardingWakeup: (payload) =>
      coordinator.wakeAgentForProjectOffboarding(payload).then(() => undefined),
  });
  coordinator.setRemoteOnboardingDispatcher((targetPeerId, payload) =>
    syncManager.dispatchRemoteProjectOnboarding(targetPeerId, payload),
  );
  coordinator.setRemoteOffboardingDispatcher((targetPeerId, payload) =>
    syncManager.dispatchRemoteProjectOffboarding(targetPeerId, payload),
  );
  service.setRemoteMembersQuerier((queryOptions) => syncManager.queryRemoteMembers(queryOptions));
  const router = createGroupChatRouter(service, {
    workbenchRoot: options.workbenchRoot,
    getRemoteNodeById: (nodeId) => options.nodesService?.getStoredNodeById(nodeId),
    resumeChannelAutoWakeup: (channelId) => coordinator.resumeChannelAutoWakeup(channelId),
    syncService: options.syncService,
  });
  const mcpRouter = createGroupChatMcpRouter(service);

  return {
    service,
    coordinator,
    syncManager,
    router,
    mcpRouter,
    handleWebSocketConnection: (ws: WebSocket) => service.handleWebSocketConnection(ws),
    handleSyncConnection: (ws: WebSocket) => syncManager.handleSyncConnection(ws),
    registerLocalMcpClients: () =>
      registerWorkbenchMcpsForLocalClients({
        serverPort: options.serverPort,
      }),
    cleanupLegacyLocalMcpClients: (cleanupOptions?: UnregisterLegacyMcpOptions) =>
      unregisterLegacyWorkbenchMcpsForLocalClients(cleanupOptions),
    start: () => {
      coordinator.start();
      syncManager.start();
    },
    stop: () => {
      syncManager.stop();
      coordinator.stop();
    },
  };
}
