/**
 * Canonical cross-stack TypeScript contract for FRIDAY multi-channel communication
 * (Main Group + Transparent DMs). Shared by `server/` and future `src/` chatroom UI.
 */

/** Canonical channel ID for the main workbench group chat. */
export const GROUP_MAIN_CHANNEL_ID = 'group' as const;

/** Role of the author who produced a workbench chat message. */
export type GroupMessageSenderType = 'owner' | 'member' | 'user' | 'system';

/**
 * Structural variant of a persisted chat message.
 * New messages are always `'chat'` (or `'system_fallback'` for crash alerts);
 * `'report'` is retained for read-only backward compatibility with historical rows.
 */
export type GroupMessageKind = 'report' | 'chat' | 'system_fallback';

/** Channel category: `'group'` for the pinned main group, `'dm'` for transparent 1-on-1 channels. */
export type GroupChannelKind = 'group' | 'dm';

/** Participant category inside a group or DM channel. */
export type GroupChannelParticipantKind = 'user' | 'owner' | 'task' | 'session';

/**
 * Canonical participant descriptor stored inside `group_channels.participants_json`.
 * Keys follow:
 * - User: `user:local`
 * - Friday owner: `task:local:_friday`
 * - Task-level (backward-compatible): `task:<nodeId>:<taskId>`
 * - Session-level (1 session = 1 independent member): `session:<nodeId>:<taskId>:<sessionId>`
 */
export type GroupChannelParticipant = {
  key: string;
  kind: GroupChannelParticipantKind;
  nodeId: string;
  nodeName?: string;
  taskId?: string | null;
  taskTitle?: string | null;
  sessionId?: string | null;
  sessionLabel?: string | null;
  agentId?: string | null;
  memberRole?: string | null;
  avatarPokemonId?: number | null;
  label: string;
};

/** Persisted chat channel record (`group` or `dm:<sortedKeyA>__<sortedKeyB>`). */
export type GroupChannelRecord = {
  id: string;
  kind: GroupChannelKind;
  title: string;
  avatar?: string | null;
  projectNodeId?: string | null;
  projectId?: string | null;
  projectStatus?: WorkbenchTaskStatus | null;
  participants: GroupChannelParticipant[];
  createdAt: string;
  updatedAt: string;
};

/** Channel list item returned by `GET /api/group/channels` and `/ws/group` channel updates. */
export type GroupChannelSummary = GroupChannelRecord & {
  lastMessageId: number | null;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  lastSenderName: string | null;
  unreadCount: number;
};

/** Image attachment archived permanently in Hub's `~/.cloudcli/assets/` media store. */
export type GroupMessageImageAttachment = {
  kind: 'image';
  filename: string;
  url: string;
  name: string;
  nodeId?: string;
  originalPath?: string;
};

/** Code/document file attachment with explicit owning node and normalized path. */
export type GroupMessageFileAttachment = {
  kind: 'file';
  nodeId: string;
  path: string;
  name: string;
};

/** Structured chat attachment stored in `group_messages.attachments_json`. */
export type GroupMessageAttachment =
  | GroupMessageImageAttachment
  | GroupMessageFileAttachment;

/** Flexible input accepted by REST/MCP `artifacts` and `attachments` fields. */
export type GroupArtifactInput =
  | string
  | {
      path: string;
      nodeId?: string;
      name?: string;
    };

/** Normalized chat message record returned by REST, MCP, and `/ws/group`. */
export type GroupMessageRecord = {
  id: number;
  msgUid: string;
  channelId: string;
  senderType: GroupMessageSenderType;
  senderName: string;
  nodeId: string;
  nodeName: string;
  taskId: string | null;
  taskTitle: string | null;
  sessionId: string | null;
  provider: string | null;
  kind: GroupMessageKind;
  background: string | null;
  conclusion: string | null;
  content: string;
  artifacts: string[];
  attachments?: GroupMessageAttachment[];
  mentions: string[];
  needsUserAttention: boolean;
  createdAt: string;
};

/** Persisted read-cursor record for a reader (optionally scoped to a channel). */
export type GroupCursorRecord = {
  readerId: string;
  channelId?: string;
  lastMessageId: number;
  updatedAt: string;
};

/** User-facing notification event routed to browser Toast or desktop SSE stream. */
export type GroupNotificationEvent = {
  id: string;
  messageId: number;
  channelId: string;
  title: string;
  body: string;
  reason: 'owner_mention' | 'needs_attention' | 'member_error';
  target: 'browser' | 'desktop';
  taskId: string | null;
  taskTitle: string | null;
  sessionId: string | null;
  provider: string | null;
  nodeId: string;
  nodeName: string;
  senderType: GroupMessageSenderType;
  senderName: string;
  createdAt: string;
};

/** Role of a session member in the FRIDAY agent chatroom. */
export type GroupMemberRole = 'owner' | 'member';

/** Live PTY execution state surfaced for a member session. */
export type GroupMemberPtyState = 'running' | 'idle' | 'exited' | 'external_locked' | 'unknown';

/** Live session-level participant returned by `list_group_members` and `GET /api/group/members`. */
export type GroupMemberRecord = {
  memberId: string;
  nodeId: string;
  nodeName: string;
  taskId: string;
  taskTitle: string;
  taskStatus: WorkbenchTaskStatus;
  repos: string[];
  sessionId: string | null;
  ptyKey?: string | null;
  provider: string;
  sessionLabel: string | null;
  avatarPokemonId?: number | null;
  role: GroupMemberRole;
  mentionHandle: string;
  alive: boolean;
  busy: boolean;
  state: GroupMemberPtyState;
  userTypingActive?: boolean;
  lastMessageAt: string | null;
  messageCount: number;
};

/** Active workbench task that currently has no bound session or live PTY. */
export type GroupUnassignedTaskRecord = {
  nodeId: string;
  nodeName: string;
  taskId: string;
  taskTitle: string;
  taskStatus: WorkbenchTaskStatus;
  repos: string[];
  role: GroupMemberRole;
  mentionHandle: string;
};

/** Failure reason when a remote peer cannot answer a real-time `members_request`. */
export type GroupMemberNodeFailureReason = 'disconnected' | 'unsupported_version' | 'timeout' | 'error';

/** Per-node reachability status included in real-time group member query responses. */
export type GroupMemberNodeStatus = {
  nodeId: string;
  nodeName: string;
  reachable: boolean;
  isLocal: boolean;
  reason?: GroupMemberNodeFailureReason;
  error?: string;
};

/** Aggregated real-time result returned by `list_group_members` and `GET /api/group/members`. */
export type GroupMembersResult = {
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes: GroupMemberNodeStatus[];
  queriedAt: string;
};

/** Response returned by `GET /api/group/channels`. */
export type GroupChannelsResponse = {
  channels: GroupChannelSummary[];
  totalUnreadCount: number;
};

/** Request body accepted by `POST /api/group/channels/dm`. */
export type CreateDmChannelRequest = {
  toTaskId?: string;
  toNodeId?: string;
  toSessionId?: string;
  toMemberId?: string;
};

/** Response returned by `POST /api/group/channels/dm`. */
export type CreateDmChannelResponse = {
  channel: GroupChannelSummary;
  created: boolean;
};

/** Response returned by `GET /api/group/messages`. */
export type GroupMessagesResponse = {
  channelId: string;
  messages: GroupMessageRecord[];
  hasMore: boolean;
  latestId: number;
  cursor: GroupCursorRecord;
  unreadCount: number;
  totalUnreadCount: number;
};

/** Request body accepted by `POST /api/group/messages`. */
export type PostGroupMessageRequest = {
  channelId?: string;
  toTaskId?: string;
  toNodeId?: string;
  toSessionId?: string;
  toMemberId?: string;
  content: string;
  artifacts?: GroupArtifactInput[];
  attachments?: GroupArtifactInput[];
  mentions?: string[];
  needsUserAttention?: boolean;
  senderType?: GroupMessageSenderType;
  senderName?: string;
  taskId?: string;
  taskTitle?: string;
  sessionId?: string;
  provider?: string;
  msgUid?: string;
};

/** Response returned by `POST /api/group/messages`. */
export type PostGroupMessageResponse = {
  channelId: string;
  channel: GroupChannelSummary;
  message: GroupMessageRecord;
  deduplicated: boolean;
  unreadCount: number;
  channelUnreadCount: number;
  totalUnreadCount: number;
};

/** Request body accepted by `POST /api/group/read`. */
export type MarkGroupReadRequest = {
  channelId?: string;
  readerId?: string;
  lastMessageId?: number;
};

/** Response returned by `POST /api/group/read`. */
export type MarkGroupReadResponse = {
  channelId: string;
  readerId: string;
  lastMessageId: number;
  unreadCount: number;
  totalUnreadCount: number;
};

/** Server-to-browser WebSocket frames broadcast over `/ws/group`. */
export type GroupWsServerFrame =
  | {
      type: 'group_chat.connected';
      latestId: number;
      unreadCount: number;
      totalUnreadCount: number;
    }
  | {
      type: 'group_chat.message';
      channelId: string;
      channel: GroupChannelSummary;
      message: GroupMessageRecord;
      unreadCount: number;
      channelUnreadCount: number;
      totalUnreadCount: number;
    }
  | {
      type: 'group_chat.unread';
      channelId: string;
      readerId: string;
      lastMessageId: number;
      unreadCount: number;
      channelUnreadCount: number;
      totalUnreadCount: number;
    }
  | {
      type: 'group_chat.channel';
      channel: GroupChannelSummary;
      totalUnreadCount: number;
    }
  | {
      type: 'group_chat.notification';
      channelId: string;
      notification: GroupNotificationEvent;
    };

/** Browser-to-server control frames accepted on `/ws/group`. */
export type GroupWsClientFrame =
  | {
      type: 'visibility';
      visibility: 'visible' | 'hidden';
    }
  | {
      type: 'read';
      channelId?: string;
      lastMessageId?: number;
    };

/** Lifecycle status of a SQLite-backed workbench task/project or subtask (FRIDAY 2.0 5-state board). */
export type WorkbenchTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';

/** Canonical alias for task lifecycle status. */
export type TaskStatus = WorkbenchTaskStatus;

/** Lifecycle status of a persistent workbench Agent (person = session). */
export type AgentStatus = 'active' | 'archived';

/** Role of an Agent inside a project (`workbench_project_members.member_role`). */
export type ProjectMemberRole = 'pm' | 'member' | 'dev' | 'qa' | 'ops' | (string & {});

/** Active project summary attached to an `AgentRecord` for reverse lookup (Agent -> Projects). */
export type AgentProjectSummary = {
  projectId: string;
  projectNodeId: string;
  projectTitle: string;
  projectStatus: WorkbenchTaskStatus;
  memberRole: ProjectMemberRole;
  joinedAt: string;
};

/** Historical/archived project participation attached to an `AgentRecord`. */
export type AgentArchivedProjectSummary = {
  projectId: string;
  projectNodeId: string;
  projectTitle: string;
  projectStatus: WorkbenchTaskStatus;
  memberRole: ProjectMemberRole;
  joinedAt: string;
  unboundAt: string | null;
};

/** Task or subtask assigned to an Agent (`workbench_tasks.assignee_agent_id`). */
export type AgentAssignedTaskSummary = {
  id: string;
  nodeId: string;
  parentId: string | null;
  parentTitle: string | null;
  title: string;
  status: WorkbenchTaskStatus;
  priority: WorkbenchTaskPriority;
  updatedAt: string;
};

/** Kind of persisted Agent prompt template (`workbench_agent_templates.kind`). */
export type AgentTemplateKind = 'global' | 'role';

/** Two-layer Agent `AGENTS.md` template stored in `workbench_agent_templates`. */
export type AgentTemplateRecord = {
  id: string;
  kind: AgentTemplateKind;
  roleName: string;
  content: string;
  sortOrder: number;
  agentCount?: number;
  createdAt: string;
  updatedAt: string;
};

/** Response returned by `GET /api/agents/templates`. */
export type AgentTemplatesPayload = {
  globalTemplate: AgentTemplateRecord;
  roleTemplates: AgentTemplateRecord[];
};

/**
 * Canonical workbench Agent record ("1 person = 1 CLI session = 1 Pokémon = 1 workspace folder").
 * Shared across `workbench_agents`, `/api/agents*`, and `friday-tasks` MCP.
 */
export type AgentRecord = {
  id: string;
  nodeId: string;
  nodeName?: string;
  name: string;
  role: string;
  provider: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  workspaceDir: string;
  launchCwd: string;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
  projects?: AgentProjectSummary[];
  archivedProjects?: AgentArchivedProjectSummary[];
  assignedTasks?: AgentAssignedTaskSummary[];
  alive?: boolean;
  busy?: boolean;
  ptyState?: GroupMemberPtyState;
};

/**
 * Project <-> Agent bidirectional membership row persisted in `workbench_project_members`.
 */
export type ProjectMemberRecord = {
  projectNodeId: string;
  projectId: string;
  agentId: string;
  agentNodeId: string;
  memberRole: ProjectMemberRole;
  joinedAt: string;
  unboundAt: string | null;
  agent?: {
    id: string;
    nodeId: string;
    name: string;
    role: string;
    provider: string;
    sessionId: string | null;
    avatarPokemonId: number | null;
    workspaceDir: string;
    launchCwd: string;
    status: AgentStatus;
    alive?: boolean;
    busy?: boolean;
  };
};

/** Mode accepted by `POST /api/tasks/:taskId/close`. */
export type TaskCloseMode = 'summarize_and_archive' | 'archive_only';

/** Response returned by `POST /api/tasks/:taskId/close`. */
export type CloseTaskResult = {
  task: WorkbenchTaskRecord;
  mode: TaskCloseMode;
  unboundMembers: ProjectMemberRecord[];
  notifyMembers: ProjectMemberRecord[];
};

/** Priority level of a workbench task. */
export type WorkbenchTaskPriority = 'low' | 'medium' | 'high';

/** Session binding linking a task to an AI CLI session (`provider` + `id`). */
export type WorkbenchTaskSessionBinding = {
  provider: string;
  id: string;
  label?: string;
};

/** File entry discovered inside a task directory (`tasks/<id>/` and `sandbox/`). */
export type WorkbenchTaskFileItem = {
  name: string;
  path: string;
  relativePath: string;
};

/** Structured checklist item persisted in `workbench_task_checklist`. */
export type WorkbenchTaskChecklistItem = {
  id: number;
  text: string;
  done: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

/** Structured artifact entry persisted in `workbench_task_artifacts`. */
export type WorkbenchTaskArtifact = {
  id: number;
  path: string;
  label: string;
  createdAt: string;
};

/**
 * Canonical workbench task record shared across SQLite persistence, `/api/tasks*` REST APIs,
 * `friday-tasks` MCP, and the frontend sidebar/kanban UI.
 */
export type WorkbenchTaskRecord = {
  id: string;
  nodeId?: string;
  title: string;
  parentId?: string;
  status: WorkbenchTaskStatus;
  priority: WorkbenchTaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  repos: string[];
  sessions: WorkbenchTaskSessionBinding[];
  members?: ProjectMemberRecord[];
  createdAt: string;
  updatedAt: string;
  checklist: { done: number; total: number };
  checklistItems?: WorkbenchTaskChecklistItem[];
  artifacts?: WorkbenchTaskArtifact[];
  taskDir: string;
  readmePath: string;
  files: WorkbenchTaskFileItem[];
};

/** Request body accepted by `POST /api/tasks/:taskId/checklist`. */
export type CreateTaskChecklistItemRequest = {
  text: string;
  done?: boolean;
  sortOrder?: number;
};

/** Request body accepted by `PATCH /api/tasks/:taskId/checklist/:itemId`. */
export type UpdateTaskChecklistItemRequest = {
  text?: string;
  done?: boolean;
  sortOrder?: number;
};

/** Request body accepted by `POST /api/tasks/:taskId/artifacts`. */
export type CreateTaskArtifactRequest = {
  path: string;
  label?: string;
};
