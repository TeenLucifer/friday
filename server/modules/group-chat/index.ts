import type { WebSocket } from 'ws';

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
  buildProjectOnboardingPrompt,
  createGroupChatCoordinator,
  formatWakeupMessageTime,
  isSameParticipantNode,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  resolveDmWakeTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  type DmWakeTarget,
  type GroupChatCoordinator,
  type GroupChatCoordinatorDependencies,
  type OwnerWakeupResult,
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
  registerGroupChatMcpForLocalClients,
  registerWorkbenchMcpsForLocalClients,
  TASKS_MCP_SERVER_NAME,
  upsertCodexMcpServerToml,
  upsertJsonMcpConfigFile,
  type McpClientRegistrationOutcome,
  type McpClientTarget,
  type RegisterLocalMcpOptions,
} from '@/modules/group-chat/group-chat.mcp-registrar.js';
import { createGroupChatRouter, type GroupChatRouterOptions } from '@/modules/group-chat/group-chat.routes.js';
import {
  buildNodeSyncCursorId,
  buildRemoteGroupSyncWsUrl,
  createGroupChatSyncManager,
  GROUP_SYNC_CAPABILITY_CHANNEL_SYNC,
  GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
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
  buildProjectChannelId,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  contentMentionsFullName,
  createGlobalProjectChannelId,
  createGroupChatService,
  DEFAULT_USER_DISPLAY_NAME,
  evaluateUserNotificationReason,
  extractInlineMentions,
  formatOwnerSessionDisplayName,
  isCoordinatorAgentId,
  isOwnerMentionToken,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  matchLongestFullNameMentions,
  messageMentionsOwner,
  messageMentionsUser,
  OWNER_DISPLAY_NAME,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseProjectChannelId,
  resolveProjectChannelRef,
  stripMarkdownCodeForMentions,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
  type ClientVisibilityState,
  type DmTargetInput,
  type EnsureDmChannelInput,
  type EnsureProjectGroupChannelInput,
  type EnsureProjectGroupChannelMember,
  type GroupChannelOriginMeta,
  type GroupChatService,
  type GroupChatServiceDependencies,
  type GroupMessageOriginMeta,
  type GroupWebSocketLike,
  type IngestRemoteGroupChannelInput,
  type IngestRemoteGroupMessageInput,
  type ListGroupMembersOptions,
  type LocalGroupMembersSnapshot,
  type RemoteAgentAvatarRecord,
  type RemoteMembersQuerier,
  type RemoteNodeAgentsFetcher,
  type RemoteNodeMembersQueryOutcome,
  type SendGroupMessageInput,
  type SyncProjectGroupChannelInput,
} from '@/modules/group-chat/group-chat.service.js';
import { deriveNodeDisplayName, type NodesService } from '@/modules/nodes/index.js';
import type { TasksService } from '@/modules/tasks/index.js';

export {
  AGENTS_MCP_SERVER_NAME,
  buildAgentParticipantKey,
  buildDmChannelId,
  buildDmWakeupPrompt,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildMainGroupUserMentionPrompt,
  buildNodeSyncCursorId,
  buildOwnerWakeupPrompt,
  buildProjectChannelId,
  buildProjectGroupWakeupPrompt,
  buildProjectOnboardingPrompt,
  buildRemoteGroupSyncWsUrl,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  contentMentionsFullName,
  createGlobalProjectChannelId,
  createGroupChatCoordinator,
  createGroupChatMcpRouter,
  createGroupChatMcpServer,
  createGroupChatRouter,
  createGroupChatService,
  createGroupChatSyncManager,
  DEFAULT_USER_DISPLAY_NAME,
  evaluateUserNotificationReason,
  extractInlineMentions,
  formatOwnerSessionDisplayName,
  formatWakeupMessageTime,
  getDefaultGroupAssetsDir,
  GROUP_IMAGE_MIME_BY_EXT,
  GROUP_MCP_SERVER_NAME,
  GROUP_SYNC_CAPABILITY_CHANNEL_SYNC,
  GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
  ingestSyncedAttachmentsToHubAssets,
  ingestSyncedAttachmentsToLocalAssets,
  isCoordinatorAgentId,
  isOwnerMentionToken,
  isProjectGroupChannelId,
  isSameParticipantNode,
  isSupportedGroupImagePath,
  MAIN_GROUP_CHANNEL_ID,
  matchLongestFullNameMentions,
  MAX_GROUP_IMAGE_ATTACHMENT_BYTES,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  messageMentionsOwner,
  messageMentionsUser,
  OWNER_DISPLAY_NAME,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseDmChannelId,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  parseProjectChannelId,
  readAttachmentBlobsForSync,
  registerGroupChatMcpForLocalClients,
  registerWorkbenchMcpsForLocalClients,
  resolveDmWakeTargets,
  resolveGroupMessageAttachments,
  resolveMainGroupUserMentionTargets,
  resolveProjectChannelRef,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  stripMarkdownCodeForMentions,
  TASKS_MCP_SERVER_NAME,
  upsertCodexMcpServerToml,
  upsertJsonMcpConfigFile,
  USER_PARTICIPANT_KEY,
  USER_READER_ID,
};

export type {
  ClientVisibilityState,
  DmTargetInput,
  DmWakeTarget,
  EnsureDmChannelInput,
  EnsureProjectGroupChannelInput,
  EnsureProjectGroupChannelMember,
  GroupAttachmentSyncBlob,
  GroupChannelOriginMeta,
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
  IngestRemoteGroupChannelInput,
  IngestRemoteGroupMessageInput,
  IngestSyncedAttachmentsOptions,
  IngestSyncedAttachmentsResult,
  ListGroupMembersOptions,
  LocalGroupMembersSnapshot,
  McpClientRegistrationOutcome,
  McpClientTarget,
  OwnerWakeupResult,
  ProjectOnboardingWakeupInput,
  ProjectOnboardingWakeupResult,
  RegisterLocalMcpOptions,
  RemoteAgentAvatarRecord,
  RemoteMembersQuerier,
  RemoteNodeAgentsFetcher,
  RemoteNodeMembersQueryOutcome,
  ResolveGroupAttachmentsOptions,
  SendGroupMessageInput,
  SyncProjectGroupChannelInput,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/mcp/group`,
 * `/api/group`, `/ws/group`, `/ws/group-sync`, and start the coordinator & multi-node sync manager.
 */
export function createGroupChatModule(options: {
  workbenchRoot: string;
  tasksService: TasksService;
  nodesService?: NodesService;
  serverPort?: number;
  resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
}) {
  const service = createGroupChatService({
    tasksService: options.tasksService,
    workbenchRoot: options.workbenchRoot,
    getRemoteNodeById: (nodeId) => options.nodesService?.getStoredNodeById(nodeId),
    listRemoteNodes: () => options.nodesService?.listStoredRemoteNodes() ?? [],
    resolveRemoteNodeName: (nodeId) => {
      const node = options.nodesService?.getStoredNodeById(nodeId);
      return node ? deriveNodeDisplayName(node.name, node.url, node.remoteHostname) : null;
    },
  });
  const coordinator = createGroupChatCoordinator({
    workbenchRoot: options.workbenchRoot,
    groupChatService: service,
    tasksService: options.tasksService,
    resolveProviderSessionId: options.resolveProviderSessionId,
  });
  const syncManager = createGroupChatSyncManager({
    groupChatService: service,
    nodesService: options.nodesService,
  });
  service.setRemoteMembersQuerier((queryOptions) => syncManager.queryRemoteMembers(queryOptions));
  const router = createGroupChatRouter(service, {
    workbenchRoot: options.workbenchRoot,
    getRemoteNodeById: (nodeId) => options.nodesService?.getStoredNodeById(nodeId),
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
