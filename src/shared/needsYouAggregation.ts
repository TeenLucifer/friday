import { useEffect, useSyncExternalStore } from 'react';

import type {
  ProviderQuotaSnapshot,
  QuotaProviderSessionItemStatus,
  QuotaResponse,
  QuotaSkippedSessionItem,
} from '@shared/quota-contract';
import { api, readApiJson } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  GroupNotification,
  WorkbenchNodeInfo,
} from '@/shared/types';

export type NeedsYouCategory =
  | 'needs_decision'
  | 'quota_limit'
  | 'circuit_or_offline'
  | 'session_reopen';

export type NeedsYouSeverity = 'critical' | 'warning';

export type NeedsYouActionTarget =
  | {
      kind: 'channel';
      channelId: string;
      msgUid?: string | null;
      resumeAutoWakeup?: boolean;
    }
  | {
      kind: 'quota';
      provider: string;
      nodeId?: string | null;
    }
  | {
      kind: 'agent';
      agentId: string;
      nodeId: string;
    };

export type NeedsYouItem = {
  id: string;
  category: NeedsYouCategory;
  severity: NeedsYouSeverity;
  title: string;
  description: string;
  badgeLabel: string;
  nodeId?: string | null;
  nodeName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  channelId?: string | null;
  channelTitle?: string | null;
  msgUid?: string | null;
  provider?: string | null;
  ptyKey?: string | null;
  resetAt?: string | null;
  timestampMs: number;
  actionTarget: NeedsYouActionTarget;
  actionLabel: string;
};

export type NeedsYouNodeInput = Pick<
  WorkbenchNodeInfo,
  'id' | 'displayName' | 'name' | 'isLocal' | 'status'
>;

export type NeedsYouAggregationInput = {
  channels?: readonly GroupChannelSummary[];
  messagesByChannel?: Readonly<Record<string, readonly GroupMessage[]>>;
  notifications?: readonly GroupNotification[];
  members?: readonly GroupMemberRecord[];
  memberNodes?: readonly GroupMemberNodeStatus[];
  workbenchNodes?: readonly NeedsYouNodeInput[];
  quotaSnapshot?: QuotaResponse | null;
  selfPeerId?: string;
  activeNodeId?: string | null;
  nowMs?: number;
};

export type NeedsYouAggregationResult = {
  totalCount: number;
  byCategoryCount: Record<NeedsYouCategory, number>;
  items: NeedsYouItem[];
  byAgentKey: Record<string, NeedsYouItem[]>;
  quotaLimitByNodeProvider: Record<string, NeedsYouItem[]>;
  offlineByNodeId: Record<string, NeedsYouItem[]>;
};

export type NeedsYouAgentLookupTarget = {
  nodeId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  provider?: string | null;
  isOffline?: boolean;
  isBusy?: boolean;
  selfPeerId?: string;
};

export const NEEDS_YOU_CATEGORY_ORDER: readonly NeedsYouCategory[] = [
  'needs_decision',
  'quota_limit',
  'circuit_or_offline',
  'session_reopen',
] as const;

export const NEEDS_YOU_CATEGORY_META: Readonly<
  Record<NeedsYouCategory, { label: string; shortLabel: string }>
> = {
  needs_decision: { label: '等待拍板', shortLabel: '待拍板' },
  quota_limit: { label: '撞限停顿', shortLabel: '撞限' },
  circuit_or_offline: { label: '熔断 / 掉线', shortLabel: '熔断掉线' },
  session_reopen: { label: '切号待重开', shortLabel: '待重开' },
};

const CATEGORY_RANK: Record<NeedsYouCategory, number> = {
  needs_decision: 0,
  quota_limit: 1,
  circuit_or_offline: 2,
  session_reopen: 3,
};

const SEVERITY_RANK: Record<NeedsYouSeverity, number> = {
  critical: 0,
  warning: 1,
};

const REOPEN_BLOCKED_NEEDS_ACTION_REASONS = new Set([
  'shared_session',
  'external_locked',
  'resume_incompatible',
  'reopen_failed',
]);

function parseTimestampMs(raw: string | null | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function cleanSingleLineExcerpt(raw: string | null | undefined, maxLength = 110): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/@\{[^}]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function isChannelIgnored(channel: GroupChannelSummary | null | undefined): boolean {
  if (!channel) return false;
  return Boolean(channel.hidden || channel.deletedAt || channel.projectStatus === 'archived');
}

function resolveNodeDisplayName(
  nodeId: string,
  selfPeerId: string,
  workbenchNodes: readonly NeedsYouNodeInput[],
  memberNodes: readonly GroupMemberNodeStatus[],
  fallback?: string | null,
): string {
  const cleanFallback = fallback?.trim();
  if (cleanFallback) return cleanFallback;
  const wbNode = workbenchNodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId);
  if (wbNode?.displayName?.trim()) return wbNode.displayName.trim();
  if (wbNode?.name?.trim()) return wbNode.name.trim();
  const memberNode = memberNodes.find((n) => normalizePeerId(n.nodeId, selfPeerId) === nodeId);
  if (memberNode?.nodeName?.trim()) return memberNode.nodeName.trim();
  return isLocalNode(nodeId, selfPeerId) ? '本机' : nodeId;
}

/** Builds a canonical lookup key `${normalizedNodeId}:${agentId}` for per-agent Needs You indexing. */
export function buildNeedsYouAgentKey(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  selfPeerId?: string,
): string | null {
  const cleanAgentId = agentId?.trim();
  if (!cleanAgentId) return null;
  const normalizedNode = normalizePeerId(nodeId, selfPeerId);
  return `${normalizedNode}:${cleanAgentId}`;
}

/** Builds a canonical lookup key `${normalizedNodeId}:${provider}` for provider-level quota blockers. */
export function buildNeedsYouNodeProviderKey(
  nodeId: string | null | undefined,
  provider: string | null | undefined,
  selfPeerId?: string,
): string | null {
  const cleanProvider = provider?.trim().toLowerCase();
  if (!cleanProvider) return null;
  const normalizedNode = normalizePeerId(nodeId, selfPeerId);
  return `${normalizedNode}:${cleanProvider}`;
}

/** Formats an ISO-8601 `resetAt` timestamp into a compact Chinese countdown string relative to `nowMs`. */
export function formatNeedsYouResetCountdown(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs)) return null;
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (diffMs < 60_000) return '< 1m 后重置';
  if (totalMinutes < 60) return `${totalMinutes}m 后重置`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m 后重置` : `${totalHours}h 后重置`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h 后重置` : `${days}d 后重置`;
}

function pickEarliestResetAt(
  resetCandidates: readonly (string | null | undefined)[],
  nowMs: number,
): string | null {
  let bestFutureIso: string | null = null;
  let bestFutureMs = Infinity;
  let bestAnyIso: string | null = null;
  let bestAnyMs = Infinity;

  for (const candidate of resetCandidates) {
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (!Number.isFinite(ms)) continue;
    if (ms > nowMs && ms < bestFutureMs) {
      bestFutureMs = ms;
      bestFutureIso = candidate;
    }
    if (ms < bestAnyMs) {
      bestAnyMs = ms;
      bestAnyIso = candidate;
    }
  }
  return bestFutureIso ?? bestAnyIso;
}

function sortNeedsYouItems(items: NeedsYouItem[]): NeedsYouItem[] {
  return [...items].sort((a, b) => {
    const catDiff = CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category];
    if (catDiff !== 0) return catDiff;
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const timeDiff = b.timestampMs - a.timestampMs;
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

function isQuotaProviderEnabledForAlerts(item: ProviderQuotaSnapshot): boolean {
  if (!item.installed) return false;
  if (item.enabled === false) return false;
  if (item.status === 'unconfigured' || item.status === 'unsupported') return false;
  return true;
}

function describeBlockedReopenReason(
  session: QuotaProviderSessionItemStatus,
  targetAccountLabel: string | null | undefined,
): { titleSuffix: string; description: string; severity: NeedsYouSeverity } {
  const targetSuffix = targetAccountLabel ? `「${targetAccountLabel}」` : '当前活跃账号';
  if (session.canReopenNow) {
    return {
      titleSuffix: '已转闲待重开',
      description: `已切至${targetSuffix}，该会话当前空闲，可一键安全重开生效`,
      severity: 'warning',
    };
  }
  switch (session.blockedReason) {
    case 'shared_session':
      return {
        titleSuffix: '共享会话待手动重开',
        description: `该会话由多位员工共享，切至${targetSuffix}后已跳过自动重开，需人工确认`,
        severity: 'warning',
      };
    case 'external_locked':
      return {
        titleSuffix: '会话被外部锁定',
        description: `切至${targetSuffix}后会话被外部终端锁定，需解锁后再重开`,
        severity: 'critical',
      };
    case 'resume_incompatible':
      return {
        titleSuffix: '无法原会话恢复',
        description: `切至${targetSuffix}后原会话协议不兼容，请前往额度面板处理或回退账号`,
        severity: 'critical',
      };
    case 'reopen_failed':
      return {
        titleSuffix: '重开失败需人工处理',
        description: `切至${targetSuffix}后自动重开失败，请前往额度面板重试`,
        severity: 'critical',
      };
    default:
      return {
        titleSuffix: '待重开生效',
        description: `已切至${targetSuffix}，请前往额度面板确认会话重开`,
        severity: 'warning',
      };
  }
}

function buildSkippedSessionItem(
  item: ProviderQuotaSnapshot,
  skipped: QuotaSkippedSessionItem,
  nodeId: string,
  nodeName: string,
  targetAccountLabel: string | null | undefined,
  fetchedMs: number,
): NeedsYouItem {
  const displayAgent = skipped.agentName?.trim() || skipped.agentId?.trim() || `${item.displayName} 会话`;
  const targetSuffix = targetAccountLabel ? `「${targetAccountLabel}」` : '当前活跃账号';
  return {
    id: `reopen:${nodeId}:${item.provider}:${skipped.ptyKey}`,
    category: 'session_reopen',
    severity: 'warning',
    title: `${displayAgent} · 共享会话待手动重开`,
    description: `已切至${targetSuffix}，该共享会话已按安全规则跳过自动重开`,
    badgeLabel: '待重开',
    nodeId,
    nodeName,
    agentId: skipped.agentId ?? null,
    agentName: skipped.agentName ?? null,
    sessionId: skipped.sessionId ?? null,
    provider: item.provider,
    ptyKey: skipped.ptyKey,
    timestampMs: fetchedMs,
    actionTarget: {
      kind: 'quota',
      provider: item.provider,
      nodeId,
    },
    actionLabel: '前往重开',
  };
}

/**
 * Pure aggregation engine collecting strictly the 4 real blocking categories for "等你拍板 / Needs You":
 * 1. `needs_decision` — unresolved `needsUserAttention` messages & `needs_attention` notifications;
 * 2. `quota_limit` — exhausted (<= 0%) or `auth_expired` active providers with `resetAt` countdown;
 * 3. `circuit_or_offline` — channel mutual-wakeup circuit breaker (`autoWakePausedAt`), offline remote nodes,
 *    `member_error` notifications, and `external_locked` blocked sessions;
 * 4. `session_reopen` — post-account-switch stale sessions that have turned idle (`canReopenNow`) or hit
 *    manual-action skip reasons (`shared_session`, `external_locked`, `resume_incompatible`, `reopen_failed`).
 *
 * Strictly excludes normally running (`busy`) and healthy idle agents so zero background noise leaks in.
 */
export function aggregateNeedsYouItems(input: NeedsYouAggregationInput): NeedsYouAggregationResult {
  const nowMs = input.nowMs ?? Date.now();
  const selfPeerId = input.selfPeerId ?? '';
  const channels = input.channels ?? [];
  const messagesByChannel = input.messagesByChannel ?? {};
  const notifications = input.notifications ?? [];
  const members = input.members ?? [];
  const memberNodes = input.memberNodes ?? [];
  const workbenchNodes = input.workbenchNodes ?? [];
  const quotaSnapshot = input.quotaSnapshot ?? null;

  const channelById = new Map<string, GroupChannelSummary>();
  for (const ch of channels) {
    channelById.set(ch.id, ch);
  }

  // Helper to resolve agentId from member list when a message or notification omits explicit `agentId`.
  const resolveAgentIdForParticipant = (
    nodeId: string,
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    taskId: string | null | undefined,
  ): string | null => {
    const explicit = agentId?.trim();
    if (explicit) return explicit;
    if (sessionId) {
      const bySession = members.find(
        (m) => normalizePeerId(m.nodeId, selfPeerId) === nodeId && m.sessionId === sessionId && m.agentId?.trim(),
      );
      if (bySession?.agentId?.trim()) return bySession.agentId.trim();
    }
    if (taskId) {
      const byTask = members.find(
        (m) => normalizePeerId(m.nodeId, selfPeerId) === nodeId && m.taskId === taskId && m.agentId?.trim(),
      );
      if (byTask?.agentId?.trim()) return byTask.agentId.trim();
    }
    return null;
  };

  const items: NeedsYouItem[] = [];
  const seenDecisionMsgUids = new Set<string>();
  const latestUserSortKeyByChannel = new Map<string, string>();

  // Pre-compute the latest user reply sortKey per channel so answered `needsUserAttention` messages drop out.
  for (const [channelId, list] of Object.entries(messagesByChannel)) {
    let latestUserSortKey = '';
    for (const msg of list ?? []) {
      if (msg.senderType === 'user' && msg.sortKey && msg.sortKey > latestUserSortKey) {
        latestUserSortKey = msg.sortKey;
      }
    }
    if (latestUserSortKey) {
      latestUserSortKeyByChannel.set(channelId, latestUserSortKey);
    }
  }

  // ---------------------------------------------------------------------------
  // Category 1: `needs_decision` (unresolved needsUserAttention messages & alerts)
  // ---------------------------------------------------------------------------
  for (const [channelId, list] of Object.entries(messagesByChannel)) {
    const channel = channelById.get(channelId);
    if (isChannelIgnored(channel)) continue;
    const latestUserSortKey = latestUserSortKeyByChannel.get(channelId) ?? '';

    for (const msg of list ?? []) {
      if (!msg.needsUserAttention) continue;
      if (msg.senderType === 'user') continue;
      if (latestUserSortKey && msg.sortKey && msg.sortKey <= latestUserSortKey) continue;
      if (msg.msgUid && seenDecisionMsgUids.has(msg.msgUid)) continue;
      if (msg.msgUid) seenDecisionMsgUids.add(msg.msgUid);

      const normalizedNode = normalizePeerId(msg.nodeId, selfPeerId);
      const resolvedAgentId = resolveAgentIdForParticipant(
        normalizedNode,
        msg.agentId,
        msg.sessionId,
        msg.taskId,
      );
      const excerpt = cleanSingleLineExcerpt(msg.conclusion || msg.content) || '等待你的回复或审批拍板';
      const channelTitle = channel?.title?.trim() || null;

      items.push({
        id: `decision:${channelId}:${msg.msgUid || msg.sortKey}`,
        category: 'needs_decision',
        severity: 'critical',
        title: `${msg.senderName?.trim() || '员工'} 等待拍板`,
        description: channelTitle ? `「${channelTitle}」${excerpt}` : excerpt,
        badgeLabel: '待拍板',
        nodeId: normalizedNode,
        nodeName: resolveNodeDisplayName(normalizedNode, selfPeerId, workbenchNodes, memberNodes, msg.nodeName),
        agentId: resolvedAgentId,
        agentName: msg.senderName?.trim() || null,
        taskId: msg.taskId ?? null,
        sessionId: msg.sessionId ?? null,
        channelId,
        channelTitle,
        msgUid: msg.msgUid || null,
        provider: msg.provider ?? null,
        timestampMs: parseTimestampMs(msg.createdAt, nowMs),
        actionTarget: {
          kind: 'channel',
          channelId,
          msgUid: msg.msgUid || null,
        },
        actionLabel: '前往拍板',
      });
    }
  }

  for (const notif of notifications) {
    if (notif.reason !== 'needs_attention') continue;
    const channel = channelById.get(notif.channelId);
    if (isChannelIgnored(channel)) continue;
    const latestUserSortKey = latestUserSortKeyByChannel.get(notif.channelId) ?? '';
    if (latestUserSortKey && notif.sortKey && notif.sortKey <= latestUserSortKey) continue;
    if (notif.msgUid && seenDecisionMsgUids.has(notif.msgUid)) continue;
    if (notif.msgUid) seenDecisionMsgUids.add(notif.msgUid);

    const normalizedNode = normalizePeerId(notif.nodeId, selfPeerId);
    const resolvedAgentId = resolveAgentIdForParticipant(
      normalizedNode,
      notif.agentId,
      notif.sessionId,
      notif.taskId,
    );
    const channelTitle = notif.channelTitle?.trim() || channel?.title?.trim() || null;
    const excerpt = cleanSingleLineExcerpt(notif.body || notif.title) || '等待你的回复或审批拍板';

    items.push({
      id: `decision:${notif.channelId}:${notif.msgUid || notif.id}`,
      category: 'needs_decision',
      severity: 'critical',
      title: `${notif.senderName?.trim() || '员工'} 等待拍板`,
      description: channelTitle ? `「${channelTitle}」${excerpt}` : excerpt,
      badgeLabel: '待拍板',
      nodeId: normalizedNode,
      nodeName: resolveNodeDisplayName(normalizedNode, selfPeerId, workbenchNodes, memberNodes, notif.nodeName),
      agentId: resolvedAgentId,
      agentName: notif.senderName?.trim() || null,
      taskId: notif.taskId ?? null,
      sessionId: notif.sessionId ?? null,
      channelId: notif.channelId,
      channelTitle,
      msgUid: notif.msgUid || null,
      provider: notif.provider ?? null,
      timestampMs: parseTimestampMs(notif.createdAt, nowMs),
      actionTarget: {
        kind: 'channel',
        channelId: notif.channelId,
        msgUid: notif.msgUid || null,
      },
      actionLabel: '前往拍板',
    });
  }

  // ---------------------------------------------------------------------------
  // Category 2 & 4: `quota_limit` & `session_reopen` (from quotaSnapshot)
  // ---------------------------------------------------------------------------
  const quotaLimitByNodeProvider: Record<string, NeedsYouItem[]> = {};
  const seenExternalLockedPtyKeys = new Set<string>();
  const seenExternalLockedAgentKeys = new Set<string>();
  const fallbackQuotaNodeId = normalizePeerId(
    quotaSnapshot?.nodeId ?? input.activeNodeId ?? selfPeerId,
    selfPeerId,
  );

  for (const providerSnap of quotaSnapshot?.items ?? []) {
    const providerNodeId = normalizePeerId(providerSnap.nodeId || fallbackQuotaNodeId, selfPeerId);
    const providerNodeName = resolveNodeDisplayName(
      providerNodeId,
      selfPeerId,
      workbenchNodes,
      memberNodes,
      providerSnap.nodeName,
    );
    const fetchedMs = parseTimestampMs(providerSnap.fetchedAt || quotaSnapshot?.queriedAt, nowMs);

    // 2. Quota limit / auth expired
    if (isQuotaProviderEnabledForAlerts(providerSnap)) {
      const exhaustedWindows = (providerSnap.groups ?? []).flatMap((group) =>
        (group.windows ?? [])
          .filter((win) => typeof win.remainingPercent === 'number' && win.remainingPercent <= 0)
          .map((win) => ({
            groupName: group.name,
            label: win.label,
            resetAt: win.resetAt,
          })),
      );
      const isAuthExpired = providerSnap.status === 'auth_expired';
      const isExhausted =
        providerSnap.status === 'ok'
        && (exhaustedWindows.length > 0
          || (typeof providerSnap.lowestRemainingPercent === 'number'
            && providerSnap.lowestRemainingPercent <= 0));

      if (isAuthExpired || isExhausted) {
        const earliestResetAt = isExhausted
          ? pickEarliestResetAt(
              exhaustedWindows.map((win) => win.resetAt),
              nowMs,
            )
          : null;
        const accountSuffix = providerSnap.activeAccountLabel?.trim()
          ? `账号 ${providerSnap.activeAccountLabel.trim()}`
          : null;
        const windowSummary =
          exhaustedWindows.length > 0
            ? exhaustedWindows
                .slice(0, 2)
                .map((w) => w.label || w.groupName)
                .filter(Boolean)
                .join(' / ')
            : '当前配额窗口';
        const countdownLabel = formatNeedsYouResetCountdown(earliestResetAt, nowMs);

        const descriptionParts = isAuthExpired
          ? [
              providerSnap.errorMessage?.trim() || '登录凭证已失效，需重新登录或切换备用账号',
              accountSuffix,
            ].filter(Boolean)
          : [
              `${windowSummary} 已撞限（0% 剩余）`,
              accountSuffix,
              countdownLabel,
            ].filter(Boolean);

        const quotaItem: NeedsYouItem = {
          id: `quota:${providerNodeId}:${providerSnap.provider}:${isAuthExpired ? 'auth_expired' : 'exhausted'}`,
          category: 'quota_limit',
          severity: 'critical',
          title: isAuthExpired
            ? `${providerSnap.displayName} 认证已失效`
            : `${providerSnap.displayName} 额度已撞限`,
          description: descriptionParts.join(' · '),
          badgeLabel: isAuthExpired ? '认证失效' : '撞限',
          nodeId: providerNodeId,
          nodeName: providerNodeName,
          provider: providerSnap.provider,
          resetAt: earliestResetAt,
          timestampMs: fetchedMs,
          actionTarget: {
            kind: 'quota',
            provider: providerSnap.provider,
            nodeId: providerNodeId,
          },
          actionLabel: '查看额度',
        };
        items.push(quotaItem);

        const providerKey = buildNeedsYouNodeProviderKey(
          providerNodeId,
          providerSnap.provider,
          selfPeerId,
        );
        if (providerKey) {
          (quotaLimitByNodeProvider[providerKey] ??= []).push(quotaItem);
        }
      }
    }

    // 4. Post-account-switch stale sessions ready to reopen (STRICTLY excluding busy running agents!)
    const sessionSummary = providerSnap.accountPool?.sessions;
    if (sessionSummary) {
      const seenPtyKeys = new Set<string>();
      for (const session of sessionSummary.sessions ?? []) {
        if (!session.needsReopen) continue;
        // Zero-noise invariant: never surface actively running, drafting, or typing sessions!
        if (
          session.busy
          || session.hasDraft
          || session.blockedReason === 'busy'
          || session.blockedReason === 'has_draft'
          || session.blockedReason === 'user_typing'
        ) {
          continue;
        }
        const isManualBlocked = Boolean(
          session.blockedReason && REOPEN_BLOCKED_NEEDS_ACTION_REASONS.has(session.blockedReason),
        );
        if (!session.canReopenNow && !isManualBlocked) {
          continue;
        }

        seenPtyKeys.add(session.ptyKey);
        const { titleSuffix, description, severity } = describeBlockedReopenReason(
          session,
          sessionSummary.targetAccountLabel,
        );
        const resolvedAgentId = resolveAgentIdForParticipant(
          providerNodeId,
          session.agentId,
          session.sessionId,
          session.taskId,
        );
        if (session.blockedReason === 'external_locked') {
          if (session.ptyKey) seenExternalLockedPtyKeys.add(session.ptyKey);
          const lockedAgentKey = buildNeedsYouAgentKey(providerNodeId, resolvedAgentId, selfPeerId);
          if (lockedAgentKey) seenExternalLockedAgentKeys.add(lockedAgentKey);
        }
        const displayAgent =
          session.agentName?.trim()
          || session.agentId?.trim()
          || `${providerSnap.displayName} 会话`;

        items.push({
          id: `reopen:${providerNodeId}:${providerSnap.provider}:${session.ptyKey}`,
          category: 'session_reopen',
          severity,
          title: `${displayAgent} · ${titleSuffix}`,
          description,
          badgeLabel: '待重开',
          nodeId: providerNodeId,
          nodeName: providerNodeName,
          agentId: resolvedAgentId,
          agentName: session.agentName?.trim() || null,
          taskId: session.taskId ?? null,
          sessionId: session.sessionId ?? null,
          provider: providerSnap.provider,
          ptyKey: session.ptyKey,
          timestampMs: fetchedMs,
          actionTarget: {
            kind: 'quota',
            provider: providerSnap.provider,
            nodeId: providerNodeId,
          },
          actionLabel: '前往重开',
        });
      }

      for (const skipped of sessionSummary.skippedSessions ?? []) {
        if (seenPtyKeys.has(skipped.ptyKey)) continue;
        // Zero-noise invariant: busy or actively drafting sessions stay out of Needs You.
        if (skipped.reason !== 'shared_session') continue;
        seenPtyKeys.add(skipped.ptyKey);
        items.push(
          buildSkippedSessionItem(
            providerSnap,
            skipped,
            providerNodeId,
            providerNodeName,
            sessionSummary.targetAccountLabel,
            fetchedMs,
          ),
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Category 3: `circuit_or_offline` (circuit-breaker, offline nodes, errors)
  // ---------------------------------------------------------------------------
  const offlineByNodeId: Record<string, NeedsYouItem[]> = {};

  // 3a. Mutual-wakeup circuit breaker (`channel.autoWakePausedAt`)
  for (const channel of channels) {
    if (isChannelIgnored(channel)) continue;
    if (!channel.autoWakePausedAt) continue;

    // For a 1v1 DM channel, link the sole non-user agent participant so its per-agent badge reflects it.
    const nonUserParticipants = (channel.participants ?? []).filter((p) => p.kind !== 'user');
    const soleAgentParticipant =
      channel.kind === 'dm' && nonUserParticipants.length === 1 ? nonUserParticipants[0] : null;
    const participantNodeId = soleAgentParticipant
      ? normalizePeerId(soleAgentParticipant.nodeId, selfPeerId)
      : channel.projectNodeId
        ? normalizePeerId(channel.projectNodeId, selfPeerId)
        : null;
    const participantAgentId = soleAgentParticipant
      ? resolveAgentIdForParticipant(
          participantNodeId ?? selfPeerId,
          soleAgentParticipant.agentId,
          soleAgentParticipant.sessionId,
          soleAgentParticipant.taskId,
        )
      : null;

    items.push({
      id: `circuit:${channel.id}`,
      category: 'circuit_or_offline',
      severity: 'critical',
      title: `${channel.title} · 互唤已熔断`,
      description:
        cleanSingleLineExcerpt(channel.autoWakePauseReason)
        || '检测到高频连续互唤，自动唤醒已暂停，需人工检查后恢复',
      badgeLabel: '已熔断',
      nodeId: participantNodeId,
      nodeName: participantNodeId
        ? resolveNodeDisplayName(participantNodeId, selfPeerId, workbenchNodes, memberNodes)
        : null,
      agentId: participantAgentId,
      agentName: soleAgentParticipant?.label ?? null,
      taskId: soleAgentParticipant?.taskId ?? null,
      sessionId: soleAgentParticipant?.sessionId ?? null,
      channelId: channel.id,
      channelTitle: channel.title,
      timestampMs: parseTimestampMs(channel.autoWakePausedAt, nowMs),
      actionTarget: {
        kind: 'channel',
        channelId: channel.id,
        resumeAutoWakeup: true,
      },
      actionLabel: '前往处理',
    });
  }

  // 3b. Offline remote nodes (deduplicated across memberNodes & workbenchNodes)
  const offlineNodeMeta = new Map<string, { nodeName: string; reasonText: string | null }>();
  for (const node of memberNodes) {
    if (node.isLocal || node.reachable) continue;
    const normalized = normalizePeerId(node.nodeId, selfPeerId);
    const reasonText =
      node.error?.trim()
      || (node.reason === 'timeout'
        ? '节点响应超时'
        : node.reason === 'unsupported_version'
          ? '节点协议版本不兼容'
          : '节点连接已断开');
    offlineNodeMeta.set(normalized, {
      nodeName: resolveNodeDisplayName(normalized, selfPeerId, workbenchNodes, memberNodes, node.nodeName),
      reasonText,
    });
  }
  for (const node of workbenchNodes) {
    if (node.isLocal || node.status === 'online') continue;
    const normalized = normalizePeerId(node.id, selfPeerId);
    if (!offlineNodeMeta.has(normalized)) {
      offlineNodeMeta.set(normalized, {
        nodeName: resolveNodeDisplayName(
          normalized,
          selfPeerId,
          workbenchNodes,
          memberNodes,
          node.displayName || node.name,
        ),
        reasonText: '远程节点当前离线',
      });
    }
  }

  for (const [offlineNodeId, meta] of offlineNodeMeta.entries()) {
    const affectedMembers = members.filter(
      (m) => normalizePeerId(m.nodeId, selfPeerId) === offlineNodeId,
    );
    const affectedChannel = channels.find(
      (ch) =>
        !isChannelIgnored(ch)
        && (normalizePeerId(ch.projectNodeId, selfPeerId) === offlineNodeId
          || (ch.ownerOffline && ch.participants?.some((p) => normalizePeerId(p.nodeId, selfPeerId) === offlineNodeId))),
    );
    const primaryAgentId = affectedMembers.find((m) => m.agentId?.trim())?.agentId?.trim() ?? null;
    const description =
      affectedMembers.length > 0
        ? `${meta.reasonText ?? '远程节点离线'}，影响 ${affectedMembers.length} 名员工响应`
        : (meta.reasonText ?? '远程节点连接已断开，请检查节点在线状态');

    const actionTarget: NeedsYouActionTarget = affectedChannel
      ? { kind: 'channel', channelId: affectedChannel.id }
      : primaryAgentId
        ? { kind: 'agent', agentId: primaryAgentId, nodeId: offlineNodeId }
        : { kind: 'channel', channelId: 'group' };

    const offlineItem: NeedsYouItem = {
      id: `offline-node:${offlineNodeId}`,
      category: 'circuit_or_offline',
      severity: 'critical',
      title: `${meta.nodeName} 已掉线`,
      description,
      badgeLabel: '已掉线',
      nodeId: offlineNodeId,
      nodeName: meta.nodeName,
      channelId: affectedChannel?.id ?? null,
      channelTitle: affectedChannel?.title ?? null,
      timestampMs: nowMs,
      actionTarget,
      actionLabel: affectedChannel ? '查看频道' : primaryAgentId ? '查看员工' : '进入群聊',
    };
    items.push(offlineItem);
    (offlineByNodeId[offlineNodeId] ??= []).push(offlineItem);
  }

  // 3c. Explicit abnormal exits / member errors (`reason === 'member_error'`) & `external_locked` members
  const seenErrorNotifKeys = new Set<string>();
  for (const notif of notifications) {
    if (notif.reason !== 'member_error') continue;
    const channel = channelById.get(notif.channelId);
    if (isChannelIgnored(channel)) continue;
    const key = notif.msgUid || notif.id;
    if (seenErrorNotifKeys.has(key)) continue;
    seenErrorNotifKeys.add(key);

    const normalizedNode = normalizePeerId(notif.nodeId, selfPeerId);
    const resolvedAgentId = resolveAgentIdForParticipant(
      normalizedNode,
      notif.agentId,
      notif.sessionId,
      notif.taskId,
    );

    items.push({
      id: `error:${notif.channelId}:${key}`,
      category: 'circuit_or_offline',
      severity: 'critical',
      title: `${notif.senderName?.trim() || '员工'} 异常退出`,
      description: cleanSingleLineExcerpt(notif.body || notif.title) || '运行异常中断，请检查会话状态',
      badgeLabel: '异常中断',
      nodeId: normalizedNode,
      nodeName: resolveNodeDisplayName(normalizedNode, selfPeerId, workbenchNodes, memberNodes, notif.nodeName),
      agentId: resolvedAgentId,
      agentName: notif.senderName?.trim() || null,
      taskId: notif.taskId ?? null,
      sessionId: notif.sessionId ?? null,
      channelId: notif.channelId,
      channelTitle: notif.channelTitle?.trim() || channel?.title?.trim() || null,
      msgUid: notif.msgUid || null,
      provider: notif.provider ?? null,
      timestampMs: parseTimestampMs(notif.createdAt, nowMs),
      actionTarget: {
        kind: 'channel',
        channelId: notif.channelId,
        msgUid: notif.msgUid || null,
      },
      actionLabel: '查看异常',
    });
  }

  for (const member of members) {
    // Zero-noise invariant: running/idle/normal exited/unknown sessions are NOT blockers.
    if (member.state !== 'external_locked') continue;
    const normalizedNode = normalizePeerId(member.nodeId, selfPeerId);
    const resolvedAgentId = member.agentId?.trim() || member.taskId;
    // Deduplicate against Category 4 `session_reopen` items already flagging the same external lock.
    if (member.ptyKey && seenExternalLockedPtyKeys.has(member.ptyKey)) continue;
    const lockedAgentKey = buildNeedsYouAgentKey(normalizedNode, resolvedAgentId, selfPeerId);
    if (lockedAgentKey && seenExternalLockedAgentKeys.has(lockedAgentKey)) continue;
    const displayName = member.sessionLabel?.trim() || member.mentionHandle?.trim() || member.taskTitle;
    items.push({
      id: `locked:${normalizedNode}:${member.memberId}`,
      category: 'circuit_or_offline',
      severity: 'warning',
      title: `${displayName} 会话被外部锁定`,
      description: '终端会话正被外部进程占用，需解锁或人工接管',
      badgeLabel: '外部锁定',
      nodeId: normalizedNode,
      nodeName: resolveNodeDisplayName(normalizedNode, selfPeerId, workbenchNodes, memberNodes, member.nodeName),
      agentId: resolvedAgentId,
      agentName: displayName,
      taskId: member.taskId,
      sessionId: member.sessionId,
      provider: member.provider,
      ptyKey: member.ptyKey ?? null,
      timestampMs: parseTimestampMs(member.lastMessageAt, nowMs),
      actionTarget: {
        kind: 'agent',
        agentId: resolvedAgentId,
        nodeId: normalizedNode,
      },
      actionLabel: '查看员工',
    });
  }

  // ---------------------------------------------------------------------------
  // Finalize: sort, count by category, and index per-agent blockers
  // ---------------------------------------------------------------------------
  const sortedItems = sortNeedsYouItems(items);
  const byCategoryCount: Record<NeedsYouCategory, number> = {
    needs_decision: 0,
    quota_limit: 0,
    circuit_or_offline: 0,
    session_reopen: 0,
  };
  const byAgentKey: Record<string, NeedsYouItem[]> = {};

  for (const item of sortedItems) {
    byCategoryCount[item.category] += 1;
    const agentKey = buildNeedsYouAgentKey(item.nodeId, item.agentId, selfPeerId);
    if (agentKey) {
      (byAgentKey[agentKey] ??= []).push(item);
    }
  }

  return {
    totalCount: sortedItems.length,
    byCategoryCount,
    items: sortedItems,
    byAgentKey,
    quotaLimitByNodeProvider,
    offlineByNodeId,
  };
}

/**
 * Resolves all real blockers affecting a specific agent (for `AgentNeedsYouBadge`).
 * Returns an empty array for normally running/idle agents with zero blockers.
 */
export function getNeedsYouItemsForAgent(
  result: NeedsYouAggregationResult,
  target: NeedsYouAgentLookupTarget,
): NeedsYouItem[] {
  const selfPeerId = target.selfPeerId ?? '';
  const normalizedNode = normalizePeerId(target.nodeId, selfPeerId);
  const cleanAgentId = target.agentId?.trim() || null;
  const cleanSessionId = target.sessionId?.trim() || null;
  const cleanTaskId = target.taskId?.trim() || null;
  const cleanProvider = target.provider?.trim().toLowerCase() || null;

  const matched = new Map<string, NeedsYouItem>();

  // 1. Direct agent-key match
  const agentKey = buildNeedsYouAgentKey(normalizedNode, cleanAgentId, selfPeerId);
  if (agentKey && result.byAgentKey[agentKey]) {
    for (const item of result.byAgentKey[agentKey]) {
      matched.set(item.id, item);
    }
  }

  // 2. Fallback sessionId/taskId match when an item had no resolved agentId
  if (cleanSessionId || cleanTaskId) {
    for (const item of result.items) {
      if (matched.has(item.id)) continue;
      if (item.agentId) continue;
      if (normalizePeerId(item.nodeId, selfPeerId) !== normalizedNode) continue;
      if (cleanSessionId && item.sessionId && item.sessionId === cleanSessionId) {
        matched.set(item.id, item);
        continue;
      }
      if (!cleanSessionId && cleanTaskId && item.taskId && item.taskId === cleanTaskId) {
        matched.set(item.id, item);
      }
    }
  }

  // 3. Offline remote node match
  if (result.offlineByNodeId[normalizedNode]) {
    for (const item of result.offlineByNodeId[normalizedNode]) {
      matched.set(item.id, item);
    }
  }

  // 4. Provider quota-limit match (suppress passive quota nag while agent is actively working `isBusy`)
  if (cleanProvider && !target.isBusy) {
    const providerKey = buildNeedsYouNodeProviderKey(normalizedNode, cleanProvider, selfPeerId);
    if (providerKey && result.quotaLimitByNodeProvider[providerKey]) {
      for (const item of result.quotaLimitByNodeProvider[providerKey]) {
        matched.set(item.id, item);
      }
    }
  }

  return sortNeedsYouItems(Array.from(matched.values()));
}

// -----------------------------------------------------------------------------
// Lightweight Cross-Module Reactive Quota Bridge (zero sidebar <-> group-chat cycle)
// -----------------------------------------------------------------------------

const NEEDS_YOU_QUOTA_STALE_MS = 90_000;

type NeedsYouQuotaCacheEntry = {
  snapshot: QuotaResponse | null;
  fetchedAtMs: number;
};

const quotaCacheByNode = new Map<string, NeedsYouQuotaCacheEntry>();
const quotaInFlightByNode = new Map<string, Promise<QuotaResponse | null>>();
const quotaReqSeqByNode = new Map<string, number>();
const quotaBridgeListeners = new Set<() => void>();

function bumpQuotaReqSeq(key: string): number {
  const next = (quotaReqSeqByNode.get(key) ?? 0) + 1;
  quotaReqSeqByNode.set(key, next);
  return next;
}

function emitQuotaBridgeChange(): void {
  for (const listener of quotaBridgeListeners) {
    listener();
  }
}

function subscribeQuotaBridge(listener: () => void): () => void {
  quotaBridgeListeners.add(listener);
  return () => {
    quotaBridgeListeners.delete(listener);
  };
}

function isQuotaResponseLike(value: unknown): value is QuotaResponse {
  return Boolean(value && typeof value === 'object' && Array.isArray((value as QuotaResponse).items));
}

function commitQuotaSnapshot(key: string, snapshot: QuotaResponse | null): void {
  quotaCacheByNode.set(key, {
    snapshot,
    fetchedAtMs: Date.now(),
  });
  emitQuotaBridgeChange();
}

/** Publishes a `QuotaResponse` into the shared Needs You bridge for reactive cross-module consumption. */
export function publishNeedsYouQuotaSnapshot(
  snapshot: QuotaResponse | null,
  nodeId?: string | null,
): void {
  const key = (nodeId ?? snapshot?.nodeId ?? '').trim();
  if (!key) return;
  bumpQuotaReqSeq(key);
  commitQuotaSnapshot(key, snapshot);
}

/** Synchronously reads the last published `QuotaResponse` for a given node (or null if none). */
export function getNeedsYouQuotaSnapshot(nodeId?: string | null): QuotaResponse | null {
  const key = (nodeId ?? '').trim();
  if (!key) return null;
  return quotaCacheByNode.get(key)?.snapshot ?? null;
}

/**
 * Fetches a fast SWR quota snapshot for `nodeId` into the shared Needs You bridge.
 * Uses per-node monotonic request sequence numbers so older slow responses can never overwrite
 * fresher snapshots. Silently returns `null` when unavailable or offline.
 */
export async function fetchNeedsYouQuotaSnapshot(
  nodeId: string,
  options?: { force?: boolean; maxAgeMs?: number },
): Promise<QuotaResponse | null> {
  const key = nodeId.trim();
  if (!key || typeof api.quota?.get !== 'function') {
    return null;
  }
  const maxAgeMs =
    typeof options?.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs)
      ? Math.max(0, options.maxAgeMs)
      : NEEDS_YOU_QUOTA_STALE_MS;
  const existing = quotaCacheByNode.get(key);
  if (
    !options?.force
    && existing
    && existing.snapshot
    && Date.now() - existing.fetchedAtMs < maxAgeMs
  ) {
    return existing.snapshot;
  }
  const inFlight = quotaInFlightByNode.get(key);
  if (inFlight && !options?.force) {
    return inFlight;
  }

  const reqSeq = bumpQuotaReqSeq(key);
  const request = Promise.resolve()
    .then(async () => {
      const response = await api.quota.get({
        nodeId: key,
        scope: 'local',
        fast: !options?.force,
        refresh: Boolean(options?.force),
      });
      if (!response || !response.ok) return null;
      const payload = await readApiJson<QuotaResponse>(response);
      if (!isQuotaResponseLike(payload)) return null;
      if (payload.nodeId && payload.nodeId !== key) return null;
      // Anti-stale guard: drop responses superseded by a newer fetch or explicit publish.
      if (quotaReqSeqByNode.get(key) !== reqSeq) {
        return quotaCacheByNode.get(key)?.snapshot ?? null;
      }
      commitQuotaSnapshot(key, payload);
      return payload;
    })
    .catch(() => null)
    .finally(() => {
      if (quotaInFlightByNode.get(key) === request) {
        quotaInFlightByNode.delete(key);
      }
    });

  quotaInFlightByNode.set(key, request);
  return request;
}

/**
 * Reactive hook reading the shared Needs You quota snapshot for `nodeId` without introducing
 * any static import cycle between `sidebar` and `group-chat`.
 */
export function useNeedsYouQuotaSnapshot(
  nodeId?: string | null,
  options?: { fetchIfMissing?: boolean },
): QuotaResponse | null {
  const key = (nodeId ?? '').trim();
  const snapshot = useSyncExternalStore(
    subscribeQuotaBridge,
    () => (key ? (quotaCacheByNode.get(key)?.snapshot ?? null) : null),
    () => null,
  );

  const shouldFetch = Boolean(options?.fetchIfMissing && key);
  useEffect(() => {
    if (!shouldFetch || !key) return;
    void fetchNeedsYouQuotaSnapshot(key);
  }, [key, shouldFetch]);

  return snapshot;
}

/** Clears the shared Needs You quota bridge (for deterministic unit tests). */
export function resetNeedsYouQuotaStoreForTests(): void {
  quotaCacheByNode.clear();
  quotaInFlightByNode.clear();
  quotaReqSeqByNode.clear();
  emitQuotaBridgeChange();
}
