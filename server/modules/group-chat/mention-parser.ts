import {
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_DISPLAY_NAME,
  OWNER_TASK_ID,
  parseGroupMemberIdTarget,
  parseParticipantKey,
} from '@/modules/group-chat/channel-addressing.js';
import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type { GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

const USER_MENTION_TOKENS = new Set(['user', '用户', '老板', 'boss', 'owner-user', 'human']);
const OWNER_MENTION_TOKENS = new Set(['星期五', '_friday', 'friday', 'all', '全体', '所有人']);
const OWNER_SESSION_TIER_SUFFIXES = new Set(['high', 'medium', 'fast']);
const INLINE_MENTION_REGEX = /(?:^|[\s(（[【,，。:：;；])@([A-Za-z0-9_\-\u4e00-\u9fa5]+(?::[A-Za-z0-9_\-.]+)*)/g;
const MENTION_WORD_BOUNDARY_AFTER = /[A-Za-z0-9_\-\u4e00-\u9fff]/;
const MENTION_PRECEDING_WORD_CHAR = /[A-Za-z0-9._-]/;

/**
 * Strips Markdown fenced code blocks (``` / ~~~) and inline code spans (`...`, ``...``)
 * so example `@name` text inside code formatting never triggers real mention extraction or wakeups.
 */
export function stripMarkdownCodeForMentions(text: string | null | undefined): string {
  if (!text) return '';
  if (!text.includes('`') && !text.includes('~')) return text;

  const out: string[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    // 1. Fenced code block starting on a line (` ``` ` or `~~~`, >= 3 repeated fence chars).
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      let linePrefixEnd = i;
      while (
        linePrefixEnd < len
        && (text[linePrefixEnd] === ' ' || text[linePrefixEnd] === '\t' || text[linePrefixEnd] === '>')
      ) {
        linePrefixEnd += 1;
      }
      const ch = text[linePrefixEnd];
      if (ch === '`' || ch === '~') {
        let fenceEnd = linePrefixEnd;
        while (fenceEnd < len && text[fenceEnd] === ch) {
          fenceEnd += 1;
        }
        const fenceLen = fenceEnd - linePrefixEnd;
        let lineEnd = text.indexOf('\n', fenceEnd);
        if (lineEnd === -1) lineEnd = len;
        const infoString = text.slice(fenceEnd, lineEnd);
        const isFencedBlock = fenceLen >= 3 && (ch === '~' || !infoString.includes('`'));
        if (isFencedBlock) {
          let cursor = lineEnd < len ? lineEnd + 1 : len;
          while (cursor < len) {
            let nextLineEnd = text.indexOf('\n', cursor);
            if (nextLineEnd === -1) nextLineEnd = len;
            let p = cursor;
            while (p < nextLineEnd && (text[p] === ' ' || text[p] === '\t' || text[p] === '>')) {
              p += 1;
            }
            let closeEnd = p;
            while (closeEnd < nextLineEnd && text[closeEnd] === ch) {
              closeEnd += 1;
            }
            const trailing = text.slice(closeEnd, nextLineEnd).trim();
            cursor = nextLineEnd < len ? nextLineEnd + 1 : len;
            if (closeEnd - p >= fenceLen && trailing === '') {
              break;
            }
          }
          out.push('\n');
          i = cursor;
          continue;
        }
      }
    }

    // 2. Inline code span (`...`, ``...``, ```...```, etc.) matching exact closing backtick run length.
    if (text[i] === '`') {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === '`') {
        tickEnd += 1;
      }
      const tickCount = tickEnd - i;
      let search = tickEnd;
      let closedAt = -1;
      while (search < len) {
        const nextTick = text.indexOf('`', search);
        if (nextTick === -1) break;
        let runEnd = nextTick;
        while (runEnd < len && text[runEnd] === '`') {
          runEnd += 1;
        }
        if (runEnd - nextTick === tickCount) {
          closedAt = runEnd;
          break;
        }
        search = runEnd;
      }
      if (closedAt !== -1) {
        out.push(' ');
        i = closedAt;
        continue;
      }
      out.push(text.slice(i, tickEnd));
      i = tickEnd;
      continue;
    }

    out.push(text[i]);
    i += 1;
  }

  return out.join('');
}

/** Extracts normalized `@target` mention tokens from freeform text, ignoring Markdown code blocks and inline code. */
export function extractInlineMentions(text: string | null | undefined): string[] {
  const sanitized = stripMarkdownCodeForMentions(text);
  if (!sanitized) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  INLINE_MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_MENTION_REGEX.exec(sanitized);
  while (match) {
    const token = match[1]?.trim();
    if (token) {
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push(token);
      }
    }
    match = INLINE_MENTION_REGEX.exec(sanitized);
  }
  return results;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches `@<member name>` occurrences outside Markdown code blocks using longest-member-name-first
 * precedence so multi-word or numbered member names (e.g. `@工程 1 号`, `@Alice Smith`, `@星期五 · high`)
 * always win over shorter prefixes (`@工程`, `@Alice`, `@星期五`) without locale-specific regex hacks.
 *
 * Returns the lowercase set of matched candidate names.
 */
export function matchLongestFullNameMentions(
  rawContent: string | null | undefined,
  candidateNames: ReadonlyArray<string | null | undefined>,
): Set<string> {
  const matched = new Set<string>();
  if (!rawContent) return matched;
  const sanitized = stripMarkdownCodeForMentions(rawContent);
  if (!sanitized || !sanitized.includes('@')) return matched;

  const normalizedCandidates: Array<{ lower: string; length: number }> = [];
  const seen = new Set<string>();
  for (const rawName of candidateNames) {
    const clean = rawName?.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalizedCandidates.push({ lower, length: lower.length });
  }
  if (normalizedCandidates.length === 0) return matched;
  normalizedCandidates.sort((a, b) => b.length - a.length);

  const sanitizedLower = sanitized.toLowerCase();
  let cursor = 0;
  while (cursor < sanitizedLower.length) {
    const atIndex = sanitizedLower.indexOf('@', cursor);
    if (atIndex === -1) break;
    if (atIndex > 0 && MENTION_PRECEDING_WORD_CHAR.test(sanitizedLower[atIndex - 1])) {
      cursor = atIndex + 1;
      continue;
    }

    const start = atIndex + 1;
    let matchedLen = 0;
    for (const candidate of normalizedCandidates) {
      if (!sanitizedLower.startsWith(candidate.lower, start)) continue;
      const end = start + candidate.length;
      if (end < sanitizedLower.length && MENTION_WORD_BOUNDARY_AFTER.test(sanitizedLower[end])) {
        continue;
      }
      matched.add(candidate.lower);
      matchedLen = candidate.length;
      break;
    }
    cursor = start + (matchedLen > 0 ? matchedLen : 0);
  }

  return matched;
}

/**
 * Checks whether `rawContent` explicitly `@mentions` `candidateName` outside Markdown code blocks
 * and inline backticks, with both ASCII & CJK word-boundary guards.
 *
 * When `knownMemberNames` is supplied, resolves overlapping names via longest-member-name-first
 * matching (preferred). When omitted (single-name check without a roster), guards against
 * trailing numbered-member suffixes so `@工程` does not falsely match `@工程 1 号`.
 */
export function contentMentionsFullName(
  rawContent: string | null | undefined,
  candidateName?: string | null,
  knownMemberNames?: ReadonlyArray<string | null | undefined>,
): boolean {
  const cleanName = candidateName?.trim();
  if (!cleanName || !rawContent) return false;
  if (knownMemberNames && knownMemberNames.length > 0) {
    const matched = matchLongestFullNameMentions(rawContent, [cleanName, ...knownMemberNames]);
    return matched.has(cleanName.toLowerCase());
  }
  const sanitized = stripMarkdownCodeForMentions(rawContent);
  if (!sanitized || !sanitized.includes('@')) return false;
  const escaped = escapeRegExp(cleanName);
  const trailingGuard = '(?![A-Za-z0-9_\\-\\u4e00-\\u9fff])(?!\\s+\\d+\\s*号)';
  const pattern = new RegExp(`(?:^|(?<![A-Za-z0-9._-]))@${escaped}${trailingGuard}`, 'i');
  return pattern.test(sanitized);
}

/** Strips leading `@` symbols and normalizes a mention token to lowercase. */
export function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/** Merges explicit `mentions` with inline `@target` tokens extracted from one or more message texts. */
export function mergeMentions(explicit: string[] | undefined, ...texts: Array<string | null | undefined>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const append = (value: string) => {
    const cleaned = value.trim().replace(/^@+/, '');
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(cleaned);
  };

  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      if (typeof item === 'string') append(item);
    }
  }
  for (const text of texts) {
    for (const found of extractInlineMentions(text)) {
      append(found);
    }
  }
  return merged;
}

/** Returns true when a message explicitly mentions the human operator (`@user`, `@用户`, or custom display name). */
export function messageMentionsUser(
  message: Pick<GroupMessageRecord, 'mentions' | 'content' | 'conclusion'>,
  extraUserAliases?: ReadonlyArray<string | null | undefined>,
): boolean {
  const extraTokens = new Set<string>();
  if (extraUserAliases) {
    for (const alias of extraUserAliases) {
      const normalized = normalizeMentionToken(alias ?? '');
      if (normalized) extraTokens.add(normalized);
    }
  }
  const matchesUserToken = (raw: string): boolean => {
    const normalized = normalizeMentionToken(raw);
    if (!normalized) return false;
    return USER_MENTION_TOKENS.has(normalized) || extraTokens.has(normalized);
  };
  for (const mention of message.mentions) {
    if (matchesUserToken(mention)) {
      return true;
    }
  }
  for (const inline of [
    ...extractInlineMentions(message.content),
    ...extractInlineMentions(message.conclusion),
  ]) {
    if (matchesUserToken(inline)) {
      return true;
    }
  }
  return false;
}

/** Returns true when a mention token targets the global coordinator (`_friday` / `星期五`). */
export function isOwnerMentionToken(raw: string): boolean {
  const normalized = normalizeMentionToken(raw);
  if (!normalized) return false;
  if (OWNER_MENTION_TOKENS.has(normalized)) return true;
  if (normalized.startsWith('星期五-') || normalized.startsWith('星期五·') || normalized.startsWith('星期五 · ')) {
    const suffix = normalized.replace(/^星期五\s*[·-]\s*/, '').trim();
    return suffix.length > 0;
  }
  if (normalized.startsWith('friday-') || normalized.startsWith('_friday-')) {
    const suffix = normalized.replace(/^_?friday-/, '').trim();
    return OWNER_SESSION_TIER_SUFFIXES.has(suffix);
  }
  if (normalized.startsWith('agent:')) {
    const parsed = parseParticipantKey(normalized);
    return Boolean(
      parsed
      && parsed.agentId
      && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub')
      && (parsed.agentId === OWNER_TASK_ID || parsed.taskId === OWNER_TASK_ID),
    );
  }
  if (normalized.startsWith('session:') || normalized.startsWith('task:')) {
    const parsed = parseParticipantKey(normalized);
    return Boolean(
      parsed
      && parsed.taskId === OWNER_TASK_ID
      && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub'),
    );
  }
  if (normalized.includes(':')) {
    const parsed = parseGroupMemberIdTarget(normalized);
    if (parsed && parsed.taskId === OWNER_TASK_ID && (parsed.nodeId === LOCAL_NODE_ID || parsed.nodeId === 'hub')) {
      return true;
    }
  }
  return false;
}

/** Returns true when a user message explicitly mentions the group owner (`@星期五`, `@_friday`, `@星期五-high`, or `local:_friday:<sid>`). */
export function messageMentionsOwner(message: Pick<GroupMessageRecord, 'mentions' | 'content' | 'conclusion'>): boolean {
  for (const mention of message.mentions) {
    if (isOwnerMentionToken(mention)) {
      return true;
    }
  }
  for (const inline of [
    ...extractInlineMentions(message.content),
    ...extractInlineMentions(message.conclusion),
  ]) {
    if (isOwnerMentionToken(inline)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates strict anti-disturbance notification routing for a newly persisted message.
 *
 * Agent-to-agent DMs and ordinary main-group messages stay silent by default.
 * User notifications fire ONLY when:
 * 1. The owner (`_friday`) mentions `@user` / `@用户` or sets `needsUserAttention: true`;
 * 2. A member explicitly sets `needsUserAttention: true` or mentions `@user` / `@用户`; or
 * 3. A system crash fallback flags `needsUserAttention: true`.
 */
export function evaluateUserNotificationReason(
  message: GroupMessageRecord,
  options?: { userDisplayName?: string | null },
): GroupNotificationEvent['reason'] | null {
  if (message.senderType === 'user') {
    return null;
  }

  const mentionsHuman = messageMentionsUser(
    message,
    options?.userDisplayName ? [options.userDisplayName] : undefined,
  );

  if (message.senderType === 'owner') {
    if (mentionsHuman) return 'owner_mention';
    if (message.needsUserAttention) return 'needs_attention';
    return null;
  }

  if (message.senderType === 'system') {
    if (message.needsUserAttention) return 'member_error';
    return null;
  }

  if (message.needsUserAttention || mentionsHuman) {
    return 'needs_attention';
  }
  return null;
}

/** Formats user-facing notification title & preview copy for a group/DM/project message. */
export function buildNotificationCopy(message: GroupMessageRecord): { title: string; body: string } {
  const scopeLabel = message.taskTitle || message.taskId || message.senderName;
  const ownerLabel = message.senderName?.trim() || OWNER_DISPLAY_NAME;
  const isProjectGroup = isProjectGroupChannelId(message.channelId);
  const isDm = message.channelId !== MAIN_GROUP_CHANNEL_ID && !isProjectGroup;
  const title = message.senderType === 'owner'
    ? (isDm ? `${ownerLabel} · 私聊提醒` : isProjectGroup ? `${ownerLabel} · 项目群提醒` : `${ownerLabel} · 工作群提醒`)
    : message.senderType === 'system'
      ? `异常提醒 · ${scopeLabel}`
      : (isDm ? `私聊提醒 · ${scopeLabel}` : isProjectGroup ? `项目群提醒 · ${scopeLabel}` : `需要关注 · ${scopeLabel}`);

  const rawBody = message.content.trim()
    || message.conclusion?.trim()
    || message.background?.trim()
    || '工作群有需要您关注的新进展';
  const compact = rawBody.replace(/\s+/g, ' ');
  const body = compact.length > 160 ? `${compact.slice(0, 157)}...` : compact;
  return { title, body };
}
