/**
 * FRIDAY v3.7.0 Phase 1 Contract F:
 * Shared contract between the loopback `/actor/*` HTTP API (`server/modules/cli/actor-api.routes.ts`),
 * the `friday` CLI (`chat` / `task` / `agent` subcommands), and spawn/readiness wiring.
 *
 * Pure dependency-free TypeScript so both Node (`server/`) and browser bundles (`src/`)
 * can import constants, route paths, and request/response shapes safely.
 */

import type { GroupMessageDeliveryMode } from './group-chat-wave3-contract.js';

export const FRIDAY_SERVER_URL_ENV = 'FRIDAY_SERVER_URL';
export const FRIDAY_ACTOR_TOKEN_ENV = 'FRIDAY_ACTOR_TOKEN';
export const FRIDAY_SESSION_ID_ENV = 'FRIDAY_SESSION_ID';
export const FRIDAY_AGENT_ID_ENV = 'FRIDAY_AGENT_ID';
export const FRIDAY_PEER_ID_ENV = 'FRIDAY_PEER_ID';
export const FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV = 'FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION';
export const FRIDAY_ACTOR_TOKEN_HEADER = 'x-friday-actor-token';

export const DEFAULT_FRIDAY_SERVER_PORT = 3001;
export const ACTOR_API_PREFIX = '/actor';

/**
 * Returns true only when legacy host MCP auto-registration (`~/.gemini/settings.json`,
 * `~/.claude.json`, `~/.codex/config.toml` and Claude `--mcp-config`) is explicitly opted in
 * via `FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`. Disabled by default in v3.7.0+.
 */
export function isLegacyMcpRegistrationEnabled(
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  return env?.[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]?.trim() === '1';
}

export const ACTOR_API_ROUTES = {
  chatSend: '/actor/chat/send',
  chatMessages: '/actor/chat/messages',
  chatChannels: '/actor/chat/channels',
  chatMembers: '/actor/chat/members',
  tasks: '/actor/tasks',
  taskById: (taskId: string) => `/actor/tasks/${encodeURIComponent(taskId)}`,
  taskArtifacts: (taskId: string) => `/actor/tasks/${encodeURIComponent(taskId)}/artifacts`,
  taskMembers: (taskId: string) => `/actor/tasks/${encodeURIComponent(taskId)}/members`,
  taskMemberById: (taskId: string, agentId: string) =>
    `/actor/tasks/${encodeURIComponent(taskId)}/members/${encodeURIComponent(agentId)}`,
  agents: '/actor/agents',
  agentById: (agentId: string) => `/actor/agents/${encodeURIComponent(agentId)}`,
} as const;

export type ActorTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';
export type ActorTaskPriority = 'low' | 'medium' | 'high';
export type ActorAgentStatus = 'active' | 'archived';
export type ActorQueryScope = 'local' | 'all';

export type ActorApiErrorResponse = {
  ok: false;
  code: string;
  error: string;
  statusCode?: number;
  details?: unknown;
};

export type ActorArtifactInput =
  | string
  | {
      path: string;
      nodeId?: string;
      name?: string;
    };

export type ActorChatSendRequest = {
  content: string;
  channelId?: string;
  toTaskId?: string;
  toNodeId?: string;
  toSessionId?: string;
  toMemberId?: string;
  toAgentId?: string;
  mentions?: string[];
  deliveryMode?: GroupMessageDeliveryMode;
  artifacts?: ActorArtifactInput[];
  attachments?: ActorArtifactInput[];
  needsUserAttention?: boolean;
  taskId?: string;
  taskTitle?: string;
  agentId?: string;
  sessionId?: string;
  provider?: string;
  senderName?: string;
  clientMsgId?: string;
};

export type ActorChatSendResponse<
  TChannel = Record<string, unknown>,
  TMessage = Record<string, unknown>,
> = {
  ok: true;
  channelId: string;
  channel: TChannel;
  message: TMessage;
  deduplicated: boolean;
  channelUnreadCount: number;
  skippedOfflineMentions: string[];
};

export type ActorChatMessagesQuery = {
  channelId?: string;
  afterCursor?: string;
  beforeCursor?: string;
  limit?: number;
  markRead?: boolean;
};

export type ActorChatMessagesResponse<TMessage = Record<string, unknown>> = {
  ok: true;
  channelId: string;
  messages: TMessage[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  latestSortKey: string;
  oldestSortKey: string;
  nextAfterCursor: string | null;
  cursor: Record<string, unknown>;
  unreadCount: number;
  totalUnreadCount: number;
};

export type ActorChatChannelsQuery = {
  includeArchived?: boolean;
  includeHidden?: boolean;
};

export type ActorChatChannelsResponse<TChannel = Record<string, unknown>> = {
  ok: true;
  actorKey: string;
  total: number;
  totalUnreadCount: number;
  channels: TChannel[];
};

export type ActorChatMembersQuery = {
  channelId?: string;
  scope?: ActorQueryScope;
  includeOffline?: boolean;
  includeArchived?: boolean;
  includeDone?: boolean;
};

export type ActorChatMembersResponse<TMember = Record<string, unknown>> = {
  ok: true;
  channelId: string | null;
  callerActorKey: string;
  total: number;
  members: TMember[];
  archivedMembers: TMember[];
  boss: {
    key: string;
    mentionId: string;
    role: 'user';
    online: boolean;
    archived: false;
    dmChannelId: string;
  };
  nodes?: Record<string, unknown>[];
  queriedAt?: string;
};

export type ActorTaskListQuery = {
  status?: ActorTaskStatus;
  parentId?: string | null;
  assigneeAgentId?: string;
  assigneeNodeId?: string;
  query?: string;
  includeArchived?: boolean;
};

export type ActorTaskListResponse<TTask = Record<string, unknown>> = {
  ok: true;
  total: number;
  tasks: TTask[];
  workbenchRoot: string;
  isLegacyWorkbench: boolean;
  tasksRoot: string;
  agentsRoot: string;
  mountedFolders: string[];
};

export type ActorTaskGetResponse<TTask = Record<string, unknown>> = {
  ok: true;
  task: TTask;
  subtasks: TTask[];
};

export type ActorTaskMemberInput = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
};

export type ActorTaskCreateRequest = {
  id?: string;
  title: string;
  parentId?: string;
  status?: ActorTaskStatus;
  priority?: ActorTaskPriority;
  description?: string;
  assigneeAgentId?: string;
  assigneeNodeId?: string;
  repos?: string[];
  members?: Array<string | ActorTaskMemberInput>;
  callerTaskId?: string;
};

export type ActorTaskUpdateRequest = {
  title?: string;
  status?: ActorTaskStatus;
  priority?: ActorTaskPriority;
  description?: string;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  repos?: string[];
};

export type ActorTaskMutationResponse<TTask = Record<string, unknown>> = {
  ok: true;
  task: TTask;
};

export type ActorTaskAttachArtifactRequest = {
  path: string;
  label?: string;
};

export type ActorTaskAttachArtifactResponse<
  TTask = Record<string, unknown>,
  TArtifact = Record<string, unknown>,
> = {
  ok: true;
  artifact: TArtifact;
  task: TTask;
};

export type ActorTaskBindMemberRequest = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  callerSessionId?: string;
};

export type ActorTaskBindMemberResponse<
  TTask = Record<string, unknown>,
  TMember = Record<string, unknown>,
> = {
  ok: true;
  member: TMember;
  task: TTask;
};

export type ActorTaskUnbindMemberQuery = {
  agentNodeId?: string;
  callerSessionId?: string;
};

export type ActorTaskUnbindMemberResponse<TTask = Record<string, unknown>> = {
  ok: true;
  removed: boolean;
  agentId: string;
  agentNodeId?: string;
  task: TTask;
};

export type ActorAgentListQuery = {
  scope?: ActorQueryScope;
  status?: ActorAgentStatus;
  query?: string;
  includeArchived?: boolean;
};

export type ActorAgentListResponse<TAgent = Record<string, unknown>> = {
  ok: true;
  total: number;
  agents: TAgent[];
  nodes: Record<string, unknown>[];
  queriedAt: string;
};

export type ActorAgentGetResponse<TAgent = Record<string, unknown>> = {
  ok: true;
  agent: TAgent;
};

export type ActorAgentCreateRequest = {
  id?: string;
  name: string;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string;
  avatarPokemonId?: number;
  persona?: string;
  extraInstructions?: string;
  initialProjects?: Array<string | { projectId: string; memberRole?: string }>;
  callerSessionId?: string;
};

export type ActorAgentUpdateRequest = {
  name?: string;
  status?: ActorAgentStatus;
  avatarPokemonId?: number;
  everstone?: boolean;
  provider?: string;
  sessionId?: string | null;
  callerSessionId?: string;
};

export type ActorAgentMutationResponse<TAgent = Record<string, unknown>> = {
  ok: true;
  agent: TAgent;
};
