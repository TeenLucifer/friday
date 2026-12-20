import type { NavigateFunction } from 'react-router-dom';

/** Identifies which coding-agent CLI backs a session, project selection or model list. */
export type LLMProvider = 'claude' | 'cursor' | 'codex' | 'opencode' | 'agy' | 'pi' | 'gemini';

/** Canonical set of 6 coding-agent CLI engines supported for FRIDAY v3.3.0 managed Agents. */
export type SupportedAgentProvider = 'agy' | 'claude' | 'codex' | 'opencode' | 'pi' | 'gemini';

/** Single selectable speed / service tier advertised by a CLI model (e.g. Codex `priority` -> `Fast`). */
export type ProviderServiceTierOption = {
  id: string;
  label: string;
  description?: string;
};

/** Result entry returned by `GET /api/providers/available` for a single CLI engine on a node. */
export type ProviderInstallProbe = {
  provider: SupportedAgentProvider;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  supportsManagedAgent: boolean;
  diagnostics?: string;
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  defaultServiceTier?: string | null;
  /** Active quota-pool account kind on this node when known (`'official' | 'api'`). */
  quotaAccountKind?: 'official' | 'api' | null;
  /** Locked model enforced by an active third-party API quota account (e.g. Codex API account `model`). */
  quotaLockedModel?: string | null;
};

/** A single conversation inside a project, as returned by the sessions API and rendered in the sidebar and chat. */
export type ProjectSession = {
  id: string;
  title?: string;
  summary?: string;
  name?: string;
  createdAt?: string;
  created_at?: string;
  updated_at?: string;
  lastActivity?: string;
  messageCount?: number;
  /** Canonical app id of the fork source; absent/null for unrelated sessions. */
  forkedFromSessionId?: string | null;
  /** Ancestor context for Projects only; excluded from pagination and the Conversations feed. */
  forkAncestors?: ProjectSession[];
  provider?: LLMProvider;
  __provider?: LLMProvider;
  // Tags the session with the owning project's DB `projectId` so UI handlers
  // (session switching, sidebar focus, etc.) can match against selectedProject.
  __projectId?: string;
  [key: string]: unknown;
};

/** Pagination metadata returned alongside a project's session page. */
type ProjectSessionMeta = {
  total?: number;
  hasMore?: boolean;
  [key: string]: unknown;
};

/** Task Master provisioning state for a project, used to decide whether the tasks tab is available. */
type ProjectTaskmasterInfo = {
  hasTaskmaster?: boolean;
  status?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** A workspace project as the UI knows it: identity, path, star state and its loaded sessions. */
export type Project = {
  projectId: string;
  displayName: string;
  fullPath: string;
  path?: string;
  /** Marks a fallback placeholder Project synthesized when no explicit Agent workspaceDir/cwd is known. */
  isFallbackProject?: boolean;
  isStarred?: boolean;
  sessions?: ProjectSession[];
  sessionMeta?: ProjectSessionMeta;
  taskmaster?: ProjectTaskmasterInfo;
  [key: string]: unknown;
};

/** Progress payload streamed while the backend enumerates projects, used to drive the sidebar loading bar. */
export type LoadingProgress = {
  kind?: 'loading_progress';
  phase?: string;
  current: number;
  total: number;
  currentProject?: string;
  [key: string]: unknown;
};

/**
 * One background task — a spawned agent, a workflow run or a backgrounded
 * command — that a session still has running after its turn ended. Listed by
 * the running-sessions poll and derived from the transcript between polls;
 * `taskId` is what `chat.stop-task` addresses.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  /** The SDK's kind: `local_agent`, `local_workflow` or `local_bash`. */
  taskType: string;
  description: string;
  workflowName?: string;
  /** When the task started (epoch ms). The activity indicator counts from the earliest. */
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/** What a busy session is doing, as shown by the activity indicator: producing a response, or only running background tasks. */
export type SessionActivity = {
  /** Provider-supplied status line; null renders the default activity label. */
  statusText: string | null;
  canInterrupt: boolean;
  /**
   * When this request was first marked as processing (client clock). Drives
   * the elapsed-time display and the stale `chat_subscribed` idle-ack guard.
   * For background-only work it is the earliest task's start.
   */
  startedAt: number;
  /**
   * Set when no response is being produced and only background tasks keep
   * the session busy. The composer stays usable: the CLI accepts a new turn
   * while they run.
   */
  background?: boolean;
  /** The background tasks the session still has running, with or without a response in flight. */
  tasks?: BackgroundTaskSummary[];
};

/** Every busy session, keyed by session id. Read it to tell whether a session is busy; check `background` to tell how. */
export type SessionActivityMap = ReadonlyMap<string, SessionActivity>;

/** Marks a session as producing a response; call it as soon as a send is dispatched so the UI reacts immediately. */
export type MarkSessionProcessing = (
  sessionId?: string | null,
  activity?: { statusText?: string | null; canInterrupt?: boolean },
) => void;

/** Marks a session's response as finished; `ifStartedBefore` lets a late acknowledgement clear only a stale run. Leaves background-only work alone, which it says nothing about. */
export type MarkSessionIdle = (
  sessionId?: string | null,
  opts?: { ifStartedBefore?: number },
) => void;

/** Records the background tasks a session still has once its turn ended; an empty list marks it idle. */
export type MarkSessionBackground = (
  sessionId: string,
  tasks: BackgroundTaskSummary[],
) => void;

/** Reads one session's current activity without subscribing to the map, for logic that runs on a websocket frame. */
export type GetSessionActivity = (sessionId: string) => SessionActivity | undefined;

/** Replaces the whole processing map with the server's view, used by the periodic running-sessions poll. */
export type SyncProcessingSessions = (
  sessions: readonly SessionActivitySnapshot[],
) => void;

/** Reports whether one session is currently producing a response; false for one that only has background tasks running. */
export type IsSessionProcessing = (sessionId?: string | null) => boolean;

/** One running session as reported by the server, before it is folded into the client-side activity map. */
export type SessionActivitySnapshot = {
  sessionId: string;
  statusText?: string | null;
  canInterrupt?: boolean;
  startedAt?: number;
  /** True when the server lists the session for its background tasks alone, with no chat run. */
  background?: boolean;
  tasks?: BackgroundTaskSummary[];
};

/**
 * One frame received from the chat websocket. The server guarantees every
 * frame carries a `kind` (provider message kinds plus gateway kinds such as
 * `chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`). The synthetic `websocket_reconnected` kind is injected
 * client-side when the socket re-opens after a drop.
 */
export type ServerEvent = {
  kind?: string;
  type?: string;
  sessionId?: string;
  seq?: number;
  [key: string]: unknown;
};

/** One selectable slash command — built-in, user-defined or skill-backed — as listed in the chat composer's command menu and executed when the user picks it. */
export type SlashCommand = {
  name: string;
  description?: string;
  namespace?: string;
  path?: string;
  type?: 'built-in' | 'custom' | 'skill' | string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** The before/after strings of a pending edit attached to a file opened in the code editor, used to drive the editor's inline merge/diff view; extra keys are tolerated because it comes straight from tool payloads. */
export type CodeEditorDiffInfo = {
  old_string?: string;
  new_string?: string;
  [key: string]: unknown;
};

/** A file handed to the code editor for viewing or editing, carrying its display name, workspace-relative path, owning DB projectId for read/save requests and any diff to highlight. */
export type CodeEditorFile = {
  name: string;
  path: string;
  // DB projectId; used by the editor to build `/api/file-tree/projects/:projectId/file`
  // URLs for reading and saving content.
  projectId?: string;
  // Captured when opening so changing the selected project cannot redirect saves.
  projectPath?: string;
  // Owning canonical peerId for multi-machine file routing.
  nodeId?: string;
  diffInfo?: CodeEditorDiffInfo | null;
  // 1-based line to reveal when the file opens (from a `path:line` reference).
  line?: number | null;
  [key: string]: unknown;
};

/** Progress, completion or failure state of one in-flight file-tree upload, produced by the upload hook and rendered by the file tree's progress banner. */
export type FileTreeUploadProgressState = {
  status: 'uploading' | 'complete' | 'error';
  progress: number;
  fileCount: number;
  uploadedCount?: number;
  fileName?: string;
  targetPath?: string;
  error?: string;
};

/** One file or directory entry in a project's file listing, with directories carrying their loaded `children`; used across the file tree for rendering, searching and filtering. */
export type FileTreeNode = {
  name: string;
  type: FileTreeItemType;
  path: string;
  size?: number;
  modified?: string;
  permissionsRwx?: string;
  children?: FileTreeNode[];
  [key: string]: unknown;
};

/** Whether a file tree entry is a file or a directory; use it instead of repeating the string union wherever `FileTreeNode`-shaped data is handled. */
type FileTreeItemType = 'file' | 'directory';

/** Payload of the git status endpoint: the current branch plus working-tree paths grouped by status, or the error and `notGitRepository` fields when the project has no usable repository. */
export type GitStatusResponse = {
  /** Actual worktree root; conversation project folders may contain independent repositories. */
  repositoryRoot?: string;
  branch?: string;
  hasCommits?: boolean;
  modified?: string[];
  added?: string[];
  deleted?: string[];
  untracked?: string[];
  /** Paths with index-side changes — mirrors the real git index. */
  staged?: string[];
  error?: string;
  details?: string;
  /** True when the project directory is not a git repository — the UI offers `git init`. */
  notGitRepository?: boolean;
};

/** A repository status snapshot used to decorate absolute paths in the workspace tree. */
export type WorkspaceGitStatus = { projectId: string; projectPath: string; repositoryRoot: string | null; status: GitStatusResponse; observedAt?: number };

/** Git change marker shared by the tree renderer and project folder rows. */
export type FileGitDecoration = { status: 'M' | 'A' | 'D' | 'U'; folder: boolean };

/** File-tree context menu target; project roots keep workspace removal distinct from deleting disk files. */
export type WorkspaceFileMenuTarget = {
  item: FileTreeNode;
  project: Project | null;
  isProjectRoot: boolean;
  x: number;
  y: number;
  key: number;
};

/** A file reference copied in the web explorer; the source stays untouched when pasted. */
export type WorkspaceFileClipboard = { projectId: string; path: string; name: string };

/** One filesystem directory returned by the browse-filesystem endpoint, used to populate workspace-path autocomplete and the folder browser. */
export type FolderSuggestion = {
  name: string;
  path: string;
  type?: string;
};

/** The shared WebSocket connection and its send function, threaded through the workspace tree so descendants can exchange live session messages. */
export type RealtimeProps = {
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
};

/** Everything the project workspace shell and its regions need from the route: the realtime connection plus the current viewport mode and the router's navigate function. */
export type ProjectWorkspaceShellProps = RealtimeProps & {
  isMobile: boolean;
  navigate: NavigateFunction;
};

/** Which content area the quick settings panel is showing: 'settings' (preference toggles) or 'commands' (slash-command list); persisted with the pin state and used by the tab bar and the panel view. */
export type QuickSettingsTab = 'settings' | 'commands';

/** Identifier of a top-level section in the settings dialog; use it whenever a tab is stored, compared or requested so deep links, the sidebar and the command palette all agree on the same set of names. */
export type SettingsMainTab = 'agents' | 'appearance' | 'git' | 'api' | 'voice' | 'tasks' | 'browser' | 'notifications' | 'plugins' | 'im' | 'about';

/** Handle returned when touch text-selection is installed on an xterm terminal; call updateHandles after the terminal reflows and dispose when tearing the terminal down. */
export type MobileTerminalSelectionManager = {
  dispose: () => void;
  updateHandles: () => void;
};

/**
 * The colour theme the user selected, persisted as the `theme` preference.
 *
 * `light` and `dark` pin the appearance; `system` follows the operating
 * system's light/dark setting and keeps following it while the app is open.
 * `system` is the default, and is also what an unrecognised stored value
 * resolves to.
 */
export type ThemeMode = 'light' | 'dark' | 'system';

/** The ordering applied to the project list, either alphabetically by name or by most recent activity, persisted alongside the user's appearance settings. */
export type ProjectSortOrder = 'name' | 'date';

/** A ProjectSession whose LLM provider has been resolved into the required __provider field, so list rendering never has to re-derive it. */
export type SessionWithProvider = ProjectSession & {
  __provider: LLMProvider;
};

/**
 * The sidebar's pending delete confirmation. One value rather than a pair of
 * nullable states, so a project dialog and a session dialog cannot both be
 * open — they are portalled at the same z-index and would stack. The project
 * variant carries the session count the dialog warns with, and the `sessions`
 * variant the ids of a bulk delete, resolved when the dialog was opened.
 */
export type PendingSidebarDeletion =
  | { kind: 'project'; project: Project; sessionCount: number }
  | { kind: 'session'; sessionId: string; sessionTitle: string }
  | { kind: 'sessions'; sessionIds: string[] };

import type {
  ProviderQuotaSnapshot as QuotaSnapshot,
  QuotaCreateApiAccountRequest,
  QuotaPoolProviderId,
  QuotaResponse as NodeQuotaResponse,
  QuotaUpdateAccountRequest,
} from '@shared/quota-contract';
import type {
  GroupMessageSortCursor,
  SyncBlobRecord,
  SyncBlobStatus,
  SyncChangesResponse,
  SyncDeltaEvent,
  SyncDomain,
  SyncOpRecord,
  SyncOpType,
  SyncWatermarkEntry,
} from '@shared/sync-contract';

export type {
  QuotaErrorCode,
  QuotaOfficialLoginCancelResponse,
  QuotaOfficialLoginFlowSnapshot,
  QuotaOfficialLoginMode,
  QuotaOfficialLoginPasteRequest,
  QuotaOfficialLoginStartRequest,
  QuotaOfficialLoginState,
  QuotaPoolProviderId,
  QuotaProviderId,
  QuotaRefreshAccountRequest,
  QuotaRefreshAccountResponse,
  QuotaStatus, QuotaWindow as QuotaWindowSnapshot,
  QuotaGroup as QuotaGroupSnapshot, QuotaBalance as QuotaBalanceSnapshot,
} from '@shared/quota-contract';

export type {
  GroupMessageSortCursor,
  SyncBlobRecord,
  SyncBlobStatus,
  SyncChangesResponse,
  SyncDeltaEvent,
  SyncDomain,
  SyncOpRecord,
  SyncOpType,
  SyncWatermarkEntry,
};

/** Response shape returned by `GET /api/sync/watermarks`. */
export type SyncWatermarksPayload = {
  peerId: string;
  instanceEpoch: string;
  localChangeSeq: number;
  watermarks: SyncWatermarkEntry[];
};

/** Lifecycle column of a workbench task on the Agent Kanban board (FRIDAY v3.0 5-state board). */
export type WorkbenchTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';

/** Priority level for sorting and highlighting workbench task cards. */
export type WorkbenchTaskPriority = 'low' | 'medium' | 'high';

/** One Codex, Claude Code or AGY session attached to a workbench task in task.yaml. */
export type WorkbenchTaskSessionBinding = {
  provider: LLMProvider;
  id: string;
  label?: string;
};

/** One file under D:/workbench/tasks/<id>/ (such as README.md or sandbox artifacts). */
export type WorkbenchTaskFileItem = {
  name: string;
  path: string;
  relativePath: string;
};

/** One repository directory available under D:/workbench for linking to a task. */
export type WorkbenchRepoInfo = {
  name: string;
  path: string;
  projectId: string | null;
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

/** Full task record served by /api/tasks combining SQLite task metadata, checklist items, and registered artifacts. */
export type WorkbenchTask = {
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
  channelId?: string | null;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  repos: string[];
  sessions: WorkbenchTaskSessionBinding[];
  createdAt: string;
  updatedAt: string;
  checklist: { done: number; total: number };
  checklistItems?: WorkbenchTaskChecklistItem[];
  artifacts?: WorkbenchTaskArtifact[];
  taskDir: string;
  readmePath: string;
  files: WorkbenchTaskFileItem[];
};

/** Payload returned by GET /api/tasks for the Kanban board and task-focused sidebar. */
export type WorkbenchTasksPayload = {
  workbenchRoot: string;
  workbenchProjectId: string | null;
  tasksRoot: string;
  tasks: WorkbenchTask[];
  availableRepos: WorkbenchRepoInfo[];
};

/** Sanitized Hub/Node entry returned by GET /api/nodes (never includes remote token plaintext). */
export type WorkbenchNodeInfo = {
  /** Permanent canonical peerId (identical to `peerId` in v3.0.0). */
  id: string;
  peerId?: string;
  name?: string;
  displayName: string;
  machineName?: string;
  remoteHostname?: string;
  url?: string;
  urls?: string[];
  insecureTls?: boolean;
  hasToken?: boolean;
  status: 'online' | 'offline';
  isLocal: boolean;
  hostname?: string;
  platform?: string;
  createdAt?: string;
  updatedAt?: string;
};

/** Response payload returned by GET /api/nodes. */
export type WorkbenchNodesListPayload = {
  success?: boolean;
  selfPeerId: string;
  selfName?: string;
  selfPlatform?: string;
  nodes: WorkbenchNodeInfo[];
};

/** Local server pairing details returned by GET /api/nodes/self for pairing on another machine. */
export type WorkbenchNodeSelfPairingInfo = {
  id: string;
  peerId?: string;
  machineName?: string;
  hostname: string;
  platform?: string;
  port: number;
  urls?: string[];
  nodeToken: string;
};

/** Connectivity and auth probe result returned by POST /api/nodes/test. */
export type WorkbenchNodeProbeResult = {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  machineName?: string;
  platform?: string;
  error?: string;
};

/** Role of the sender for a workbench group chat message. */
export type GroupMessageSenderType = 'owner' | 'member' | 'user' | 'system';

/** Structural variant of a group chat message (structured report, regular chat, or system fallback). */
export type GroupMessageKind = 'report' | 'chat' | 'system_fallback';

/** Channel category: `'group'` for the pinned main group, `'dm'` for transparent 1-on-1 channels. */
export type GroupChannelKind = 'group' | 'dm';

/** Participant category inside a group or DM channel. */
export type GroupChannelParticipantKind = 'user' | 'owner' | 'task' | 'session';

/** Canonical participant descriptor stored inside `group_channels.participants_json`. */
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

/** Persisted chat channel record (`group`, `project:<uuid>`, or `dm:<sortedKeyA>__<sortedKeyB>`). */
export type GroupChannelRecord = {
  id: string;
  kind: GroupChannelKind;
  title: string;
  avatar?: string | null;
  projectNodeId?: string | null;
  projectId?: string | null;
  projectStatus?: WorkbenchTaskStatus | null;
  participants: GroupChannelParticipant[];
  rev?: number;
  deletedAt?: string | null;
  hidden?: boolean;
  autoWakePausedAt?: string | null;
  autoWakePauseReason?: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Channel list item returned by `GET /api/group/channels` and `/ws/group` channel updates. */
export type GroupChannelSummary = GroupChannelRecord & {
  lastMessageSortKey: string | null;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  lastSenderName: string | null;
  lastSenderType?: GroupMessageSenderType | null;
  lastSenderNodeId?: string | null;
  lastSenderAgentId?: string | null;
  lastSenderSessionId?: string | null;
  lastSenderTaskId?: string | null;
  unreadCount: number;
  ownerOffline?: boolean;
};

/** Image attachment archived permanently in local media/blob storage. */
export type GroupMessageImageAttachment = {
  kind: 'image';
  filename: string;
  url: string;
  name: string;
  nodeId?: string;
  originalPath?: string;
  sha256?: string;
  mimeType?: string;
  blobUrl?: string;
};

/** Code/document file attachment with explicit owning node and normalized path. */
export type GroupMessageFileAttachment = {
  kind: 'file';
  nodeId: string;
  path: string;
  name: string;
};

/** Structured chat attachment returned alongside `GroupMessage.attachments`. */
export type GroupMessageAttachment =
  | GroupMessageImageAttachment
  | GroupMessageFileAttachment;

/** Persisted workbench group chat message returned by GET/POST /api/group/messages and /ws/group. */
export type GroupMessage = {
  msgUid: string;
  sortKey: string;
  channelId: string;
  senderType: GroupMessageSenderType;
  senderName: string;
  nodeId: string;
  nodeName: string;
  taskId: string | null;
  taskTitle: string | null;
  agentId?: string | null;
  sessionId: string | null;
  provider: string | null;
  avatarPokemonId?: number | null;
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

/** Persisted Max-CRDT reader cursor returned alongside group chat history and read acknowledgements. */
export type GroupCursor = {
  readerId: string;
  channelId?: string;
  lastReadSortKey: string;
  updatedHlc?: string;
  updatedAt?: string;
};

/** Role of a session member in the FRIDAY agent chatroom. */
export type GroupMemberRole = 'owner' | 'member';

/** Live PTY execution state surfaced for a member session. */
export type GroupMemberPtyState = 'running' | 'idle' | 'exited' | 'external_locked' | 'unknown';

/** Live session-level participant returned by `GET /api/group/members`. */
export type GroupMemberRecord = {
  memberId: string;
  agentId?: string | null;
  mentionId?: string | null;
  avatarPokemonId?: number | null;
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
  role: GroupMemberRole;
  mentionHandle: string;
  alive: boolean;
  busy: boolean;
  /** Authoritative channel ID currently being executed by this live busy PTY (null when idle or non-channel CLI work). */
  activeChannelId?: string | null;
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
  platform?: string;
  reachable: boolean;
  isLocal: boolean;
  reason?: GroupMemberNodeFailureReason;
  error?: string;
};

/** Aggregated real-time result returned by `GET /api/group/members`. */
export type GroupMembersPayload = {
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes: GroupMemberNodeStatus[];
  queriedAt: string;
};

/** Response returned by `GET /api/group/channels`. */
export type GroupChannelsPayload = {
  channels: GroupChannelSummary[];
  totalUnreadCount: number;
};

/** Response returned by `PATCH /api/group/channels/:channelId/hidden`. */
export type GroupSetChannelHiddenPayload = {
  channel: GroupChannelSummary;
  totalUnreadCount: number;
};

/** Response returned by `POST /api/group/channels/dm`. */
export type GroupCreateDmPayload = {
  channel: GroupChannelSummary;
  created: boolean;
};

/** Paginated response returned by GET /api/group/messages. */
export type GroupMessagesPayload = {
  channelId: string;
  messages: GroupMessage[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  hasMoreAfter?: boolean;
  anchorMsgUid?: string | null;
  latestSortKey: string;
  oldestSortKey: string;
  cursor: GroupCursor;
  unreadCount: number;
  totalUnreadCount?: number;
};

/** Filter category accepted by `GET /api/group/messages/search`. */
export type GroupMessageSearchKind = 'all' | 'image' | 'file';

/** Per-channel match aggregation returned inside `GET /api/group/messages/search`. */
export type GroupMessageSearchChannelSummary = {
  channelId: string;
  matchCount: number;
  latestMessage?: GroupMessage | null;
  latestCreatedAt?: string | null;
  latestPreview?: string | null;
};

/** Response returned by `GET /api/group/messages/search`. */
export type GroupMessageSearchPayload = {
  ok?: boolean;
  items: GroupMessage[];
  total: number;
  hasMore: boolean;
  channelSummary: GroupMessageSearchChannelSummary[];
};

/** Response returned by POST /api/group/messages. */
export type GroupPostMessagePayload = {
  channelId: string;
  channel?: GroupChannelSummary;
  message: GroupMessage;
  deduplicated: boolean;
  unreadCount: number;
  channelUnreadCount?: number;
  totalUnreadCount?: number;
  skippedOfflineMentions?: string[];
  syncOp?: SyncOpRecord;
};

/** Response returned by POST /api/group/read. */
export type GroupMarkReadPayload = {
  channelId: string;
  cursor: GroupCursor;
  unreadCount: number;
  channelUnreadCount?: number;
  totalUnreadCount?: number;
  syncOp?: SyncOpRecord;
};

/** User-facing notification event pushed to the browser when foreground Toast alerts are allowed. */
export type GroupNotification = {
  id: string;
  msgUid: string;
  sortKey: string;
  channelId: string;
  channelTitle?: string | null;
  title: string;
  body: string;
  reason: 'owner_mention' | 'needs_attention' | 'member_error';
  target: 'browser' | 'desktop';
  taskId: string | null;
  taskTitle: string | null;
  agentId?: string | null;
  sessionId: string | null;
  provider: string | null;
  nodeId: string;
  nodeName: string;
  senderType: GroupMessageSenderType;
  senderName: string;
  senderAvatarPokemonId?: number | null;
  createdAt: string;
};

/** Transport mode for the FRIDAY <-> Feishu IM bridge. */
export type FeishuBridgeMode = 'lark-cli' | 'sdk';

/** Live runtime connection state of the Feishu IM bridge. */
export type FeishuBridgeConnectionState =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected'
  | 'disabled'
  | 'error';

/** Persisted Feishu IM bridge configuration returned by `GET /api/im/feishu/status` (appSecret is never returned in plaintext). */
export type FeishuBridgeConfig = {
  platform?: 'feishu';
  enabled: boolean;
  mode: FeishuBridgeMode;
  appId: string;
  hasAppSecret: boolean;
  appSecretMasked?: string | null;
  ownerOpenId: string;
  ownerName: string;
  p2pChatId?: string | null;
  updatedAt?: string | null;
};

/** Patch payload accepted by `PUT /api/im/feishu/config`. */
export type FeishuBridgeConfigPatch = {
  enabled?: boolean;
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
  ownerOpenId?: string;
  ownerName?: string;
};

/** Active local coordinator bound 1v1 to the node's Feishu bridge. */
export type FeishuBridgeCoordinator = {
  agentId: string | null;
  name: string | null;
  avatarPokemonId?: number | null;
  dmChannelId?: string | null;
};

/** Runtime connectivity and probe metadata returned by `GET /api/im/feishu/status`. */
export type FeishuBridgeRuntime = {
  status?: FeishuBridgeConnectionState;
  state?: FeishuBridgeConnectionState;
  connected?: boolean;
  mode?: FeishuBridgeMode;
  botName?: string | null;
  botOpenId?: string | null;
  ownerOpenId?: string | null;
  ownerName?: string | null;
  larkCliAvailable?: boolean;
  larkCliBotReady?: boolean;
  connectedAt?: string | null;
  lastError?: string | null;
  lastEventAt?: string | null;
};

/** Response returned by `GET /api/im/feishu/status`, `PUT /api/im/feishu/config`, and `POST /api/im/feishu/reset-owner`. */
export type FeishuBridgeStatusResponse = {
  ok: boolean;
  config: FeishuBridgeConfig;
  coordinator?: FeishuBridgeCoordinator | null;
  runtime: FeishuBridgeRuntime;
};

/** Payload accepted by `POST /api/im/feishu/test`. */
export type FeishuBridgeTestPayload = {
  mode?: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
};

/** Response returned by `POST /api/im/feishu/test`. */
export type FeishuBridgeTestResponse = {
  ok: boolean;
  reachable?: boolean;
  botName?: string | null;
  botOpenId?: string | null;
  ownerOpenId?: string | null;
  ownerName?: string | null;
  error?: string | null;
};

/** Canonical evolution trigger category normalized from official Pokémon evolution chains. */
export type PokemonEvolutionTrigger = 'level-up' | 'item' | 'happiness' | 'trade' | 'other';

/** Single directed evolution step from one National Pokédex species ID (1..1025) to another. */
export type PokemonEvolutionEdge = {
  to: number;
  minLevel: number;
  trigger: PokemonEvolutionTrigger;
};

/** Optional progression & evolution fields attached to hydrated `AgentRecord` payloads. */
export type AgentProgressionFields = {
  expTokens?: number;
  exp?: number;
  level?: number;
  currentLevelExp?: number;
  nextLevelExp?: number;
  levelProgressPct?: number;
  isMaxLevel?: boolean;
  everstone?: boolean;
  availableEvolutions?: PokemonEvolutionEdge[];
};

/** Shared canonical workbench Agent record contract (mirroring server `AgentRecord`). */
export type AgentRecord = AgentProgressionFields & {
  id: string;
  nodeId: string;
  nodeName?: string;
  name: string;
  isCoordinator: boolean;
  provider: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  workspaceDir: string;
  launchCwd: string;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
  alive?: boolean;
  busy?: boolean;
  ptyState?: GroupMemberPtyState;
};

/** Paired older machines have no pool controls or activation flag. */
type LegacyOptional = 'enabled' | 'platform' | 'source' | 'supportsAccountPool';
export type ProviderQuotaSnapshot = Omit<QuotaSnapshot, LegacyOptional> & Partial<Pick<QuotaSnapshot, LegacyOptional>>;

/* Every change targets a reviewed revision of one node's local account pool. */
export type QuotaChange = {
  provider: QuotaPoolProviderId;
  expectedRevision: number;
} & (
  | { action: 'capture'; label: string }
  | ({ action: 'add' } & QuotaCreateApiAccountRequest)
  | ({ action: 'edit'; id: string } & QuotaUpdateAccountRequest)
  | { action: 'remove'; id: string }
  | { action: 'activate'; id: string; idempotencyKey: string }
  | { action: 'reopen'; ptyKeys: string[] }
);

/** Response payload returned by `GET /api/quota`. */
export type QuotaResponse = Pick<NodeQuotaResponse, 'lowestRemainingPercent' | 'queriedAt' | 'cached'> & {
  nodeId?: string;
  stale?: boolean;
  items: ProviderQuotaSnapshot[];
};

// --- Mobile IM PWA (FRIDAY v3.4.0) ---

/** Target descriptor passed when opening a read-only attachment/chat file preview on mobile. */
export type MobileFilePreviewTarget = {
  filePath: string;
  nodeId: string;
  title: string;
  channelId: string;
};

/** Single-column drill-down route stack entries for FRIDAY v3.4.0 mobile IM web/PWA. */
export type MobileRouteView =
  | { kind: 'list' }
  | { kind: 'chat'; channelId: string; highlightMsgUid?: string }
  | { kind: 'info'; channelId: string }
  | { kind: 'search'; channelId?: string }
  | { kind: 'file-preview'; filePath: string; nodeId: string; title: string; channelId: string }
  | { kind: 'observer-list' };
