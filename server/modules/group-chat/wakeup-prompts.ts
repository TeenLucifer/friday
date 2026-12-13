import { USER_GLOBAL_ID } from '@shared/sync-contract.js';
import {
  buildAgentParticipantKey,
  buildGroupMemberId,
  buildGroupMentionHandle,
  OWNER_DISPLAY_NAME,
  USER_PARTICIPANT_KEY,
} from '@/modules/group-chat/channel-addressing.js';
import type { GroupChannelParticipant, GroupMessageRecord } from '@/shared/types.js';

export const MAX_WAKEUP_MESSAGE_BODY_CHARS = 3_000;
export const MAX_WAKEUP_BATCH_BODY_CHARS = 8_000;
const MIN_WAKEUP_OLDER_MESSAGE_BODY_CHARS = 200;

export type ProjectOnboardingWakeupInput = {
  projectId: string;
  projectTitle: string;
  projectDir?: string | null;
  projectNodeId?: string | null;
  projectNodeName?: string | null;
  isCrossNodeProject?: boolean;
  repos?: string[];
  projectChannelId: string;
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
};

export type ProjectOnboardingWakeupResult =
  | {
    status: 'skipped';
    reason: 'owner_self' | 'subtask_or_archived' | 'deduplicated' | 'invalid_input' | 'remote_unavailable';
  }
  | { status: 'queued_busy'; agentId: string; projectId: string }
  | {
    status: 'dispatched';
    dispatchStatus: 'reused' | 'created';
    agentId: string;
    projectId: string;
    sessionId?: string;
  }
  | { status: 'remote_notified'; agentId: string; agentNodeId: string; projectId: string };

export type ProjectOffboardingWakeupInput = {
  projectNodeId: string;
  projectNodeName?: string | null;
  projectId: string;
  projectTitle: string;
  projectDir?: string | null;
  repos?: string[];
  projectChannelId?: string | null;
  agentId: string;
  agentNodeId?: string;
  agentName?: string;
  memberRole?: string;
  provider?: string;
  sessionId?: string;
  unbindEventId?: string | null;
  isCrossNodeProject?: boolean;
};

export type ProjectOffboardingWakeupResult =
  | {
    status: 'skipped';
    reason:
      | 'owner_self'
      | 'subtask_or_archived'
      | 'never_launched'
      | 'session_mismatch'
      | 'deduplicated'
      | 'invalid_input'
      | 'remote_unavailable';
  }
  | { status: 'queued_busy'; agentId: string; projectId: string }
  | {
    status: 'dispatched';
    dispatchStatus: 'reused' | 'created';
    agentId: string;
    projectId: string;
    sessionId: string;
  }
  | { status: 'remote_notified'; agentId: string; agentNodeId: string; projectId: string };

export function summarizeRecentOutput(raw: string): string {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tail = lines.slice(-3).join(' / ');
  return tail.length > 220 ? `${tail.slice(0, 217)}...` : tail;
}

function extractNormalizedMessageBody(msg: GroupMessageRecord): string {
  if (msg.kind === 'report') {
    const parts = [
      msg.background ? `背景：${msg.background}` : null,
      msg.conclusion ? `结论：${msg.conclusion}` : null,
      !msg.background && !msg.conclusion ? msg.content : null,
    ].filter(Boolean);
    return parts.join(' | ').replace(/\s+/g, ' ').trim();
  }
  return (msg.content || msg.conclusion || '').replace(/\s+/g, ' ').trim();
}

function sliceSafeUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatMessageSummaryBody(
  msg: GroupMessageRecord,
  maxBodyChars = MAX_WAKEUP_MESSAGE_BODY_CHARS,
): string {
  const raw = extractNormalizedMessageBody(msg);
  let body = raw;
  if (raw.length > maxBodyChars) {
    const clipped = sliceSafeUtf16(raw, maxBodyChars).trimEnd();
    body = `${clipped}…（原文共 ${raw.length} 字，完整内容请调用 read_group_messages 查看）`;
  }
  return msg.artifacts.length > 0 ? `${body} | 附件：${msg.artifacts.join(', ')}` : body;
}

function formatBatchMessageSummaryBodies(
  messages: GroupMessageRecord[],
  options?: {
    maxMessageChars?: number;
    maxBatchChars?: number;
  },
): string[] {
  if (messages.length === 0) return [];
  const maxMessageChars = Math.max(1, options?.maxMessageChars ?? MAX_WAKEUP_MESSAGE_BODY_CHARS);
  const maxBatchChars = Math.max(maxMessageChars, options?.maxBatchChars ?? MAX_WAKEUP_BATCH_BODY_CHARS);

  const desired = messages.map((msg) => Math.min(extractNormalizedMessageBody(msg).length, maxMessageChars));
  const totalDesired = desired.reduce((acc, len) => acc + len, 0);

  if (totalDesired <= maxBatchChars) {
    return messages.map((msg) => formatMessageSummaryBody(msg, maxMessageChars));
  }

  // Over batch budget: guarantee the newest message can retain up to `maxMessageChars`,
  // reserve a readable floor for earlier messages, then distribute remaining budget newest-first.
  const count = messages.length;
  const newestDesired = desired[count - 1];
  const olderFloor = count <= 1
    ? maxMessageChars
    : Math.max(
        1,
        Math.min(
          MIN_WAKEUP_OLDER_MESSAGE_BODY_CHARS,
          Math.floor((maxBatchChars - newestDesired) / (count - 1)),
        ),
      );

  const allocated = desired.map((len, idx) =>
    idx === count - 1 ? newestDesired : Math.min(len, olderFloor),
  );
  let remaining = Math.max(0, maxBatchChars - allocated.reduce((acc, len) => acc + len, 0));

  for (let i = count - 2; i >= 0 && remaining > 0; i -= 1) {
    const extraNeed = desired[i] - allocated[i];
    if (extraNeed <= 0) continue;
    const grant = Math.min(extraNeed, remaining);
    allocated[i] += grant;
    remaining -= grant;
  }

  return messages.map((msg, idx) => formatMessageSummaryBody(msg, allocated[idx]));
}

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Parses a message `createdAt` string (ISO-8601 or bare SQLite UTC `YYYY-MM-DD HH:mm:ss`)
 * into epoch milliseconds, returning `null` if missing or unparseable.
 */
export function parseWakeupMessageTimestampMs(createdAt: string | null | undefined): number | null {
  if (typeof createdAt !== 'string') return null;
  const trimmed = createdAt.trim();
  if (!trimmed) return null;
  const normalized = SQLITE_UTC_TIMESTAMP_REGEX.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsedMs = Date.parse(normalized);
  return Number.isFinite(parsedMs) ? parsedMs : null;
}

/**
 * Formats a message timestamp into a compact local-time prefix for terminal wakeup prompts:
 * - Same local calendar day as `nowMs`: `[HH:mm]` (e.g. `[20:18]`)
 * - Different local calendar day: `[MM-DD HH:mm]` (e.g. `[12-06 18:30]`)
 * - Missing or unparseable timestamp: `''` (smoothly omitted).
 */
export function formatWakeupMessageTime(
  createdAt: string | null | undefined,
  nowMs = Date.now(),
): string {
  const parsedMs = parseWakeupMessageTimestampMs(createdAt);
  if (parsedMs === null) return '';

  const msgDate = new Date(parsedMs);
  const nowDate = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const hh = pad2(msgDate.getHours());
  const mm = pad2(msgDate.getMinutes());
  const isSameLocalDay =
    msgDate.getFullYear() === nowDate.getFullYear()
    && msgDate.getMonth() === nowDate.getMonth()
    && msgDate.getDate() === nowDate.getDate();

  if (isSameLocalDay) {
    return `[${hh}:${mm}]`;
  }
  const month = pad2(msgDate.getMonth() + 1);
  const day = pad2(msgDate.getDate());
  return `[${month}-${day} ${hh}:${mm}]`;
}

function resolveUserSenderLabel(msg: GroupMessageRecord): string {
  return msg.senderName?.trim() || '用户';
}

const MCP_REPLY_VISIBILITY_NOTICE =
  '重要：你在终端直接打印的文字在聊天窗口中不可见！凡是需要回复用户/对方，必须调用 `friday-group` MCP 的 `send_group_message` 发回本频道（如 Claude Code 延迟加载了 MCP 工具，请先用 `ToolSearch` 搜索加载 `send_group_message` 再调用）。';

const USER_MUST_REPLY_NOTICE =
  '用户亲自发来的消息（哪怕只是 `hello` 或简短问候）务必调用 `send_group_message` 简短回复，切勿沉默';

const STRUCTURED_MENTION_POLICY_NOTICE =
  `唤醒规则：正文手打 \`@名字\` 仅作展示、不会触发唤醒！如需点名唤醒成员或通知用户，必须在 \`send_group_message\` 的 \`mentions\` 参数传入结构化 ID（\`agent:<peerId>:<agentId>\` / \`session:<peerId>:<taskId>:<sessionId>\` / \`${USER_GLOBAL_ID}\`；项目群全员用 \`all\`），可从 \`list_group_members\` 的 \`mentionId\` 获取。`;

/** Formats a compact batch wakeup prompt for `_friday` summarizing unread main-group messages. */
export function buildOwnerWakeupPrompt(
  messages: GroupMessageRecord[],
  options?: { targetSessionId?: string; nowMs?: number },
): string {
  const sessionHint = options?.targetSessionId ? `、sessionId="${options.targetSessionId}"` : '';
  const nowMs = options?.nowMs ?? Date.now();
  const header = `[总工作群新消息 · 共 ${messages.length} 条] 请审阅以下消息并决定下一步统筹动作（可调用 list_group_members 查看全群在线成员与 mentionId；回复总工作群请调用 send_group_message 且务必带 taskId="_friday"${sessionHint}；如需私下跟进某个任务或具体会话请直接用 send_group_message 指定 toTaskId / toSessionId / toNodeId / toMemberId 发起单聊；仅在需要用户拍板、审批或存在阻塞异常时再在 mentions 传入 "${USER_GLOBAL_ID}" 或设置 needsUserAttention=true；${STRUCTURED_MENTION_POLICY_NOTICE}${MCP_REPLY_VISIBILITY_NOTICE}）：`;
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    if (msg.senderType === 'user' && msg.kind !== 'system_fallback') {
      return `- ${timePrefix}[${resolveUserSenderLabel(msg)}]${attentionFlag} ${body}`;
    }
    const origin = [msg.nodeName || msg.nodeId, msg.taskTitle || msg.taskId || msg.senderName]
      .filter(Boolean)
      .join(' · ');
    const kindLabel = msg.kind === 'system_fallback' ? '系统告警' : '群聊';
    const memberId = msg.taskId && msg.sessionId
      ? buildGroupMemberId({ nodeId: msg.nodeId, taskId: msg.taskId, sessionId: msg.sessionId })
      : null;
    const mentionHandle = msg.taskId ? buildGroupMentionHandle(msg.taskId) : null;
    const identityTags = [
      memberId ? `member=${memberId}` : null,
      mentionHandle ? `handle=${mentionHandle}` : null,
    ].filter(Boolean);
    const identitySuffix = identityTags.length > 0 ? ` (${identityTags.join(', ')})` : '';
    return `- ${timePrefix}[${kindLabel}][${origin}]${identitySuffix}${attentionFlag} ${body}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

/** Formats a wakeup prompt for a task or specific session receiving unread messages inside a transparent 1-on-1 DM channel. */
export function buildDmWakeupPrompt(options: {
  channelId: string;
  targetTaskId: string;
  targetSessionId?: string;
  messages: GroupMessageRecord[];
  /** Earlier DM messages omitted before the earliest injected message during cursorless initial wakeup. */
  skippedEarlierCount?: number;
  /** True when earlier DM history exists before the earliest injected message (enables on-demand `beforeCursor` hint). */
  hasEarlierHistory?: boolean;
  nowMs?: number;
}): string {
  const {
    channelId,
    targetTaskId,
    targetSessionId,
    messages,
    skippedEarlierCount = 0,
    hasEarlierHistory = false,
  } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const hasUserMessage = messages.some((msg) => msg.senderType === 'user');
  const replyPolicy = hasUserMessage
    ? USER_MUST_REPLY_NOTICE
    : '如果只是确认收到且无实质补充或新任务，无需再发客套回复以免造成无效循环对话';
  const header = `[单聊新消息 · 频道 ${channelId} · 共 ${messages.length} 条] 请审阅以下单聊消息并按需处理（如需回复对方请调用 friday-group MCP 的 send_group_message，传入 channelId="${channelId}"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${MCP_REPLY_VISIBILITY_NOTICE}${replyPolicy}）：`;
  const earliestSortKey = messages[0]?.sortKey;
  const safeSkipped = Number.isFinite(skippedEarlierCount) ? Math.max(0, Math.floor(skippedEarlierCount)) : 0;
  let historyHintLine = '';
  if (earliestSortKey) {
    if (safeSkipped > 0) {
      historyHintLine = `\n上下文提示：本单聊此前另有 ${safeSkipped} 条历史消息未一并注入，如缺上下文请调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeCursor="${earliestSortKey}"\`、\`limit=15\` 按需往前翻看。`;
    } else if (hasEarlierHistory) {
      historyHintLine = `\n上下文提示：如需回顾更早历史对话，可调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeCursor="${earliestSortKey}"\`、\`limit=15\` 按需往前翻看。`;
    }
  }
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const origin = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? (msg.senderName?.trim() || OWNER_DISPLAY_NAME)
        : [msg.nodeName || msg.nodeId, msg.taskTitle || msg.taskId || msg.senderName]
          .filter(Boolean)
          .join(' · ');
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${origin}]${attentionFlag} ${body}`;
  });
  return `${header}${historyHintLine}\n${lines.join('\n')}`;
}

function joinProjectMemoryPath(projectDir: string): string {
  const trimmed = projectDir.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}memory.md`;
}

function formatProjectOwnerNodeLabel(
  projectNodeId?: string | null,
  projectNodeName?: string | null,
): string {
  const cleanId = projectNodeId?.trim() || '';
  const cleanName = projectNodeName?.trim() || '';
  if (cleanName && cleanId && cleanName !== cleanId) {
    return `${cleanName} (${cleanId})`;
  }
  return cleanName || cleanId;
}

/** Formats a wakeup prompt for a project member receiving targeted triggering message(s) in a project-scoped group chat (`project:<uuid>`). */
export function buildProjectGroupWakeupPrompt(options: {
  channelId: string;
  channelTitle: string;
  targetTaskId: string;
  targetSessionId?: string;
  /** Recipient's project-scoped role (e.g. `'pm'`, `'member'`, `'dev'`, `'qa'`); `'pm'` injects PM guidance. */
  memberRole?: string | null;
  projectId?: string | null;
  projectDir?: string | null;
  projectNodeId?: string | null;
  projectNodeName?: string | null;
  isCrossNodeProject?: boolean;
  repos?: string[];
  participants?: ReadonlyArray<GroupChannelParticipant>;
  messages: GroupMessageRecord[];
  /** Unread non-system messages between the member's previous read cursor and the earliest triggering message that were intentionally skipped to avoid context bloat. */
  skippedBackgroundCount?: number;
  /** True when earlier channel history exists before the earliest triggering message (enables on-demand `beforeCursor` hint even when `skippedBackgroundCount === 0`). */
  hasEarlierHistory?: boolean;
  nowMs?: number;
}): string {
  const {
    channelId,
    channelTitle,
    targetTaskId,
    targetSessionId,
    memberRole,
    projectId,
    projectDir,
    projectNodeId,
    projectNodeName,
    isCrossNodeProject = false,
    repos,
    participants,
    messages,
    skippedBackgroundCount = 0,
    hasEarlierHistory = false,
  } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const hasUserMessage = messages.some((msg) => msg.senderType === 'user');
  const replyPolicy = hasUserMessage
    ? USER_MUST_REPLY_NOTICE
    : '如果只是确认收到且无实质补充，无需回复以免造成无效循环对话';
  const header = `[项目群新消息 · ${channelTitle} (${channelId}) · 共 ${messages.length} 条] 请审阅以下项目群消息并按需处理（如需在项目群回复请调用 friday-group MCP 的 send_group_message，传入 channelId="${channelId}"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${STRUCTURED_MENTION_POLICY_NOTICE}${MCP_REPLY_VISIBILITY_NOTICE}${replyPolicy}）：`;
  const isProjectPm = memberRole?.trim().toLowerCase() === 'pm';
  const roleIdentityPart = isProjectPm
    ? '本项目身份：PM（遵循 friday-pm skill 推进）'
    : '本项目身份：成员（按当前任务加载对应岗位 skill）';
  const cleanProjectId = projectId?.trim() || '';
  const cleanProjectDir = projectDir?.trim() || '';
  const cleanRepos = (repos ?? []).map((item) => item.trim()).filter(Boolean);
  const ownerNodeLabel = formatProjectOwnerNodeLabel(projectNodeId, projectNodeName);
  const effectiveDirDisplay = cleanProjectDir || (isCrossNodeProject && cleanProjectId ? `tasks/${cleanProjectId}` : '');
  const contextParts = [
    roleIdentityPart,
    isCrossNodeProject && ownerNodeLabel ? `项目所属节点：${ownerNodeLabel}` : null,
    effectiveDirDisplay ? `项目目录：\`${effectiveDirDisplay}\`` : null,
    cleanRepos.length > 0 ? `关联仓库：${cleanRepos.map((repo) => `\`${repo}\``).join('、')}` : null,
  ].filter(Boolean);
  const contextLine = `\n${contextParts.join(' · ')}`;
  const memoryPath = cleanProjectDir
    ? joinProjectMemoryPath(cleanProjectDir)
    : cleanProjectId
      ? `tasks/${cleanProjectId}/memory.md`
      : '';
  const crossNodeMemoryPrefix = isCrossNodeProject
    ? (ownerNodeLabel ? `位于项目所属节点 ${ownerNodeLabel}，` : '位于项目所属远端节点，')
    : '';
  const memoryLine = memoryPath
    ? `\n项目经验文档：\`${memoryPath}\`（${crossNodeMemoryPrefix}开干前先读；有环境约定、红线或踩坑经验，按文档头规则直接补充更新）`
    : `\n项目经验文档：项目目录下的 \`memory.md\`（${crossNodeMemoryPrefix}开干前先读；有环境约定、红线或踩坑经验，按文档头规则直接补充更新）`;
  const memberHintEntries: string[] = [];
  if (Array.isArray(participants) && participants.length > 0) {
    for (const participant of participants) {
      if (participant.kind === 'user') {
        memberHintEntries.push(`${participant.label || '用户'}=\`${USER_PARTICIPANT_KEY}\``);
        continue;
      }
      const structuredId = participant.agentId?.trim() && participant.nodeId?.trim()
        ? buildAgentParticipantKey(participant.nodeId.trim(), participant.agentId.trim())
        : participant.key;
      const displayLabel = participant.label?.trim() || participant.taskId || structuredId;
      memberHintEntries.push(`${displayLabel}=\`${structuredId}\``);
    }
  }
  const participantsLine = memberHintEntries.length > 0
    ? `\n本群成员结构化 ID（写入 \`mentions\` 数组才唤醒，全员用 \`all\`）：${memberHintEntries.join('、')}`
    : '';
  const earliestTriggerSortKey = messages[0]?.sortKey;
  const safeSkipped = Number.isFinite(skippedBackgroundCount) ? Math.max(0, Math.floor(skippedBackgroundCount)) : 0;
  let historyHintLine = '';
  if (earliestTriggerSortKey) {
    if (safeSkipped > 0) {
      historyHintLine = `\n上下文提示：本群此前另有 ${safeSkipped} 条背景消息未一并注入，如缺上下文请调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeCursor="${earliestTriggerSortKey}"\`、\`limit=15\` 按需往前翻看。`;
    } else if (hasEarlierHistory) {
      historyHintLine = `\n上下文提示：如需回顾更早历史讨论，可调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeCursor="${earliestTriggerSortKey}"\`、\`limit=15\` 按需往前翻看。`;
    }
  }
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const origin = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? (msg.senderName?.trim() || OWNER_DISPLAY_NAME)
        : [msg.nodeName || msg.nodeId, msg.senderName || msg.taskTitle || msg.taskId]
          .filter(Boolean)
          .join(' · ');
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${origin}]${attentionFlag} ${body}`;
  });
  return `${header}${contextLine}${memoryLine}${participantsLine}${historyHintLine}\n${lines.join('\n')}`;
}

/** Formats a wakeup prompt when any non-system sender (user, coordinator, or member) explicitly `@`-mentions a member in the Main Group. */
export function buildMainGroupUserMentionPrompt(options: {
  targetTaskId: string;
  targetSessionId?: string;
  messages: GroupMessageRecord[];
  nowMs?: number;
}): string {
  const { targetTaskId, targetSessionId, messages } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const hasUserMessage = messages.some((msg) => msg.senderType === 'user');
  const uniqueSenderLabels: string[] = [];
  for (const msg of messages) {
    const shortLabel = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? (msg.senderName?.trim() || OWNER_DISPLAY_NAME)
        : (msg.senderName?.trim() || msg.taskTitle?.trim() || msg.taskId?.trim() || msg.agentId?.trim() || '群成员');
    if (shortLabel && !uniqueSenderLabels.includes(shortLabel)) {
      uniqueSenderLabels.push(shortLabel);
    }
  }
  const senderSummary = uniqueSenderLabels.join('、') || '群成员';
  const replyPolicy = hasUserMessage
    ? `${USER_MUST_REPLY_NOTICE}；若需私下跟进也可直接发单聊`
    : '若需私下跟进也可直接发单聊；如果只是确认收到且无实质补充，无需回复以免造成无效循环对话';
  const header = `[总工作群 · ${senderSummary} @了你 · 共 ${messages.length} 条] ${senderSummary}在总工作群点名了你，请审阅并按需处理（如需在总工作群回复请调用 friday-group MCP 的 send_group_message，传入 channelId="group"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${STRUCTURED_MENTION_POLICY_NOTICE}${MCP_REPLY_VISIBILITY_NOTICE}${replyPolicy}）：`;
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const origin = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? [msg.nodeName || msg.nodeId, msg.senderName?.trim() || OWNER_DISPLAY_NAME].filter(Boolean).join(' · ')
        : [msg.nodeName || msg.nodeId, msg.senderName || msg.taskTitle || msg.taskId || msg.agentId]
          .filter(Boolean)
          .join(' · ') || '群成员';
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${origin}]${attentionFlag} ${body}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

/** Builds the concise onboarding prompt delivered when an agent is newly bound to a project. */
export function buildProjectOnboardingPrompt(input: ProjectOnboardingWakeupInput): string {
  const isPm = input.memberRole?.trim().toLowerCase() === 'pm';
  const roleLabel = isPm ? '项目 PM' : '项目成员';
  const cleanProjectId = input.projectId.trim();
  const cleanTitle = input.projectTitle.trim() || cleanProjectId;
  const cleanDir = input.projectDir?.trim() || '';
  const cleanRepos = (input.repos ?? []).map((item) => item.trim()).filter(Boolean);
  const isCrossNode = Boolean(input.isCrossNodeProject);
  const ownerNodeLabel = formatProjectOwnerNodeLabel(input.projectNodeId, input.projectNodeName);
  const memoryPath = cleanDir
    ? joinProjectMemoryPath(cleanDir)
    : cleanProjectId
      ? `tasks/${cleanProjectId}/memory.md`
      : '';
  const crossNodePrefix = isCrossNode
    ? (ownerNodeLabel ? `位于项目所属节点 ${ownerNodeLabel}，` : '位于项目所属远端节点，')
    : '';
  const lines = [
    `[项目入组通知 · ${cleanTitle}] 你已被绑定加入项目「${cleanTitle}」（项目 ID：${cleanProjectId}，角色：${roleLabel}，项目专属群：${input.projectChannelId}）。`,
    isPm
      ? '- 本项目身份：PM（请先加载并遵循 friday-pm skill 推进项目统筹、评审与验收）。'
      : '- 本项目身份：成员（按当前任务加载对应岗位 skill）。',
  ];
  if (cleanDir) {
    lines.push(
      `- 项目文档目录：\`${cleanDir}\`（${crossNodePrefix}请重点阅读其中的 \`README.md\` 与项目经验文档 \`${memoryPath}\`）。`,
    );
  } else if (memoryPath) {
    lines.push(
      `- 项目经验文档：\`${memoryPath}\`（${crossNodePrefix}请重点阅读项目的 \`README.md\` 与该 \`memory.md\`）。`,
    );
  }
  if (cleanRepos.length > 0) {
    lines.push(`- 关联代码仓库：${cleanRepos.map((repo) => `\`${repo}\``).join('、')}。`);
  }
  const step1 = isPm
    ? '1. 立即加载并遵循 `friday-pm` skill，重点通读项目 `README.md` 与项目经验文档 `memory.md`，了解项目背景、目标、约束与当前进展；'
    : '1. 立即重点通读项目 `README.md` 与项目经验文档 `memory.md`，了解项目背景、目标、约束与当前进展；';
  const step2 = memoryPath
    ? `2. 后续遇到项目级环境约定、架构/产品红线或真实踩坑经验，按文档头规则直接补充维护进该项目经验文档 \`${memoryPath}\`；`
    : '2. 后续遇到项目级环境约定、架构/产品红线或真实踩坑经验，按文档头规则直接补充维护进该项目经验文档 `memory.md`；';
  lines.push(
    '请按以下 3 步完成入组准备：',
    step1,
    step2,
    `3. 读完后在项目群调用 \`friday-group\` MCP 的 \`send_group_message\`（传入 \`channelId="${input.projectChannelId}"\`、\`taskId="${cleanProjectId}"\`）发 1-2 句简短报到，确认已入组读完文档、随时待命（禁止发长文，不要在 \`mentions\` 传入 \`${USER_GLOBAL_ID}\`，不要设置 \`needsUserAttention\`）。`,
  );
  return lines.join('\n');
}

/**
 * Builds the silent offboarding prompt delivered when an active, previously launched agent
 * is removed from a project so it can distill unrecorded project knowledge into `memory.md`
 * without posting to any chat channel.
 */
export function buildProjectOffboardingPrompt(input: ProjectOffboardingWakeupInput): string {
  const cleanProjectId = input.projectId.trim();
  const cleanTitle = input.projectTitle.trim() || cleanProjectId;
  const cleanDir = input.projectDir?.trim() || '';
  const cleanRepos = (input.repos ?? []).map((item) => item.trim()).filter(Boolean);
  const isCrossNode = Boolean(input.isCrossNodeProject);
  const ownerNodeLabel = formatProjectOwnerNodeLabel(input.projectNodeId, input.projectNodeName);
  const memoryPath = cleanDir
    ? joinProjectMemoryPath(cleanDir)
    : cleanProjectId
      ? `tasks/${cleanProjectId}/memory.md`
      : 'memory.md';
  const memoryLocationHint = isCrossNode
    ? `（位于项目所属节点 ${ownerNodeLabel || '远端节点'}，请确认指向该所属节点项目经验文档）`
    : '';
  const lines = [
    `[项目离组沉淀 · ${cleanTitle}] 你已被移出项目「${cleanTitle}」（项目 ID：${cleanProjectId}）。本次为静默离组沉淀通知。`,
    `- 项目经验文档：\`${memoryPath}\`${memoryLocationHint}。`,
  ];
  if (cleanRepos.length > 0) {
    lines.push(`- 关联代码仓库：${cleanRepos.map((repo) => `\`${repo}\``).join('、')}。`);
  }
  lines.push(
    '请按以下要求静默完成离组沉淀：',
    `1. 回顾你参与该项目期间尚未留档的环境约定、架构/产品红线、真实踩坑避坑经验或未完交接项；`,
    `2. 若有新增有价值内容，按文档头规则直接补充写入项目经验文档 \`${memoryPath}\`；若无新增内容，直接跳过并结束本轮即可；`,
    '3. 严禁在项目群、总工作群、单聊或任何聊天频道调用 `send_group_message` 发送消息（你已离开该项目，无需报备或道别，且不可向已退项目群发消息）。',
  );
  return lines.join('\n');
}
