import { QUOTA_PROVIDER_ORDER } from '@shared/quota-contract';
import { isRemoteNode } from '@/shared/nodeRouting';
import type {
  ProviderQuotaSnapshot,
  QuotaBalanceSnapshot,
  QuotaGroupSnapshot,
  QuotaProviderId,
  QuotaWindowSnapshot,
} from '@/shared/types';

export type QuotaBarTone = 'healthy' | 'warning' | 'critical';

/** Controls whether quota bars display remaining headroom (`remaining`) or consumed usage (`used`). */
export type QuotaPercentDisplayMode = 'remaining' | 'used';

/** Storage key for the user's quota percentage display preference (`remaining` | `used`). */
export const QUOTA_PERCENT_DISPLAY_MODE_KEY = 'friday:quota:percent-display-mode:v1';

/** Reads the persisted quota percentage display mode, defaulting cleanly to `remaining`. */
export function readQuotaPercentDisplayMode(): QuotaPercentDisplayMode {
  if (typeof localStorage === 'undefined') return 'remaining';
  try {
    return localStorage.getItem(QUOTA_PERCENT_DISPLAY_MODE_KEY) === 'used' ? 'used' : 'remaining';
  } catch {
    return 'remaining';
  }
}

/** Persists the quota percentage display mode preference safely. */
export function writeQuotaPercentDisplayMode(mode: QuotaPercentDisplayMode): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(QUOTA_PERCENT_DISPLAY_MODE_KEY, mode);
  } catch {
    // Ignore restricted/private storage errors.
  }
}

/** Resolves the clamped 0-100 display percentage for a window according to `remaining` or `used` mode. */
export function resolveQuotaWindowDisplayPercent(
  windowItem: Pick<QuotaWindowSnapshot, 'remainingPercent' | 'usedPercent'>,
  mode: QuotaPercentDisplayMode = 'remaining',
): number {
  const remaining = Number.isFinite(windowItem.remainingPercent)
    ? Math.max(0, Math.min(100, Math.round(windowItem.remainingPercent)))
    : 0;
  if (mode === 'remaining') {
    return remaining;
  }
  if (typeof windowItem.usedPercent === 'number' && Number.isFinite(windowItem.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(windowItem.usedPercent)));
  }
  return Math.max(0, Math.min(100, 100 - remaining));
}

/** Returns true when a snapshot carries actual quota windows or balance figures. */
export function hasEffectiveQuotaData(item: ProviderQuotaSnapshot): boolean {
  const hasWindows = Array.isArray(item.groups) && item.groups.some((group) => group.windows.length > 0);
  const hasBalances = Array.isArray(item.balances) && item.balances.length > 0;
  return hasWindows || hasBalances;
}

/** Installed CLIs stay visible so the user can add their first account. */
export function shouldDisplayQuotaCard(item: ProviderQuotaSnapshot): boolean {
  return item.installed !== false;
}

/** Keep empty desktop columns rather than stretching one or two cards. */
export function getQuotaGridClassName(): string {
  return 'grid grid-cols-1 items-start gap-[18px] md:grid-cols-2 lg:grid-cols-3';
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

function normalizeLabel(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Maps remaining percentage onto color thresholds: >=20% healthy, 10-19% warning, <10% critical. */
export function getQuotaBarTone(remainingPercent: number): QuotaBarTone {
  if (!Number.isFinite(remainingPercent)) return 'healthy';
  if (remainingPercent >= 20) return 'healthy';
  if (remainingPercent >= 10) return 'warning';
  return 'critical';
}

/** Formats an ISO reset timestamp into a concise Chinese countdown (e.g. `46m 后重置`, `5天22h 后重置`). */
export function formatResetCountdown(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (Number.isNaN(targetMs)) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) {
    return '即将重置';
  }

  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}天${hours}h 后重置` : `${days}天 后重置`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h${minutes}m 后重置` : `${hours}h 后重置`;
  }
  return `${minutes}m 后重置`;
}

/** Formats an ISO reset timestamp into a compact cc-switch style countdown (e.g. `46m`, `4h47m`, `5d22h`, `即将重置`). */
export function formatCompactResetCountdown(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (Number.isNaN(targetMs)) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) {
    return '即将重置';
  }

  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d${padTwo(hours)}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h${padTwo(minutes)}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

function isHostLikeLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/.*)?$/.test(trimmed)) return true;
  if (/^\[[0-9a-f:]+\](?::\d+)?(?:\/.*)?$/i.test(trimmed)) return true;
  if (/^localhost(?::\d+)?(?:\/.*)?$/i.test(trimmed)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:\/.*)?$/i.test(trimmed)) return true;
  return false;
}

function resolveShortPeriodLabel(windowItem: Pick<QuotaWindowSnapshot, 'id' | 'label' | 'windowSeconds'>): string {
  const id = (windowItem.id ?? '').trim().toLowerCase();
  const label = (windowItem.label ?? '').trim();
  const normalized = label.toLowerCase();
  if (windowItem.windowSeconds === 5 * 3600 || /(?:^|[_-])(?:5h|five[_-]?hour)(?:$|[_-])/.test(id) || /^5h\b/i.test(normalized)) {
    return '5h';
  }
  if (windowItem.windowSeconds === 7 * 24 * 3600 || /(?:^|[_-])(?:week|weekly|7d|seven[_-]?day)(?:$|[_-])/.test(id) || /周|weekly|7d/i.test(normalized)) {
    return '周';
  }
  if (windowItem.windowSeconds === 24 * 3600 || /(?:^|[_-])(?:day|daily|1d)(?:$|[_-])/.test(id) || /日额度|每日|daily/i.test(normalized)) {
    return '日';
  }
  if (windowItem.windowSeconds === 30 * 24 * 3600 || /(?:^|[_-])(?:month|monthly)(?:$|[_-])/.test(id) || /月额度|每月|monthly/i.test(normalized)) {
    return '月';
  }
  if (/(?:^|[_-])session(?:$|[_-])/.test(id) || /会话/.test(label)) {
    return '会话';
  }
  const fallback = label.replace(/\s*额度$/, '').trim() || label || windowItem.id;
  return isHostLikeLabel(fallback) ? '' : fallback;
}

/**
 * Maps a provider's quota group + window onto a compact cc-switch style row label:
 * - AGY: `Gemini 5h`, `Gemini 周`, `Claude 5h`, `Claude 周`, `Pro Argon`
 * - Codex / Claude: `5h`, `周` (retaining distinct model prefixes like `Opus 周` / `Sonnet 周`)
 * - API channels whose group/window falls back to a bare host or IP fall back to `额度`.
 */
export function formatCompactQuotaRowLabel(
  provider: QuotaProviderId,
  group: Pick<QuotaGroupSnapshot, 'name' | 'windows'>,
  windowItem: Pick<QuotaWindowSnapshot, 'id' | 'label' | 'windowSeconds'>,
): string {
  const period = resolveShortPeriodLabel(windowItem);
  const groupName = (group.name ?? '').trim();
  const combined = `${groupName} ${windowItem.id ?? ''} ${windowItem.label ?? ''}`.toLowerCase();

  if (provider === 'agy') {
    if (combined.includes('argon')) {
      if (period === '5h') return 'Pro Argon 5h';
      if (group.windows.length > 1 && period) return `Pro Argon ${period}`;
      return 'Pro Argon';
    }
    if (combined.includes('gemini')) {
      return period ? `Gemini ${period}` : 'Gemini';
    }
    if (combined.includes('claude')) {
      return period ? `Claude ${period}` : 'Claude';
    }
    if (combined.includes('gpt') || combined.includes('openai')) {
      return period ? `GPT ${period}` : 'GPT';
    }
    const shortGroup = groupName.replace(/\s+models?\b/i, '').trim();
    if (shortGroup && shortGroup.toLowerCase() !== 'agy' && !isHostLikeLabel(shortGroup)) {
      return period ? `${shortGroup} ${period}` : shortGroup;
    }
    return period || '额度';
  }

  // Preserve distinct per-model buckets (e.g. Claude Opus / Sonnet weekly limits).
  const idLower = (windowItem.id ?? '').toLowerCase();
  const labelLower = (windowItem.label ?? '').toLowerCase();
  for (const modelTag of ['Opus', 'Sonnet', 'Haiku'] as const) {
    const tagLower = modelTag.toLowerCase();
    if (idLower.includes(tagLower) || labelLower.includes(tagLower)) {
      return period ? `${modelTag} ${period}` : modelTag;
    }
  }

  return period || '额度';
}

/** Builds a rich hover tooltip for a compact quota bar row (carries AGY model details & concrete reset clock). */
export function buildQuotaRowTooltip(
  group: Pick<QuotaGroupSnapshot, 'name' | 'description'>,
  windowItem: Pick<QuotaWindowSnapshot, 'label' | 'resetAt'>,
  nowMs: number = Date.now(),
): string {
  const parts: string[] = [];
  const groupName = group.name?.trim();
  const windowLabel = windowItem.label?.trim();
  if (groupName && windowLabel && groupName.toLowerCase() !== windowLabel.toLowerCase()) {
    parts.push(`${groupName} · ${windowLabel}`);
  } else if (windowLabel || groupName) {
    parts.push(windowLabel || groupName || '');
  }
  const description = formatQuotaGroupDescription(group.description);
  if (description) {
    parts.push(description);
  }
  const countdown = formatResetCountdown(windowItem.resetAt, nowMs);
  const clock = formatResetClock(windowItem.resetAt, nowMs);
  if (countdown && clock) {
    parts.push(`${countdown} (${clock})`);
  } else if (countdown || clock) {
    parts.push(countdown || clock || '');
  }
  return parts.filter(Boolean).join('\n');
}

/** Formats an ISO reset timestamp into a concrete local wall-clock time (`HH:mm` today, else `MM/DD HH:mm`). */
export function formatResetClock(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (Number.isNaN(targetMs)) return null;

  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const timePart = `${padTwo(target.getHours())}:${padTwo(target.getMinutes())}`;
  const isSameDay =
    target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();

  if (isSameDay) {
    return timePart;
  }
  return `${padTwo(target.getMonth() + 1)}/${padTwo(target.getDate())} ${timePart}`;
}

/** Returns false when a group heading merely duplicates the card header (e.g. `Codex` + `Pro` -> `Codex Pro`). */
export function shouldShowGroupHeader(
  groupName: string | undefined,
  item: Pick<ProviderQuotaSnapshot, 'displayName' | 'planLabel'>,
): boolean {
  const normalizedGroup = normalizeLabel(groupName);
  if (!normalizedGroup) return false;
  const normalizedDisplay = normalizeLabel(item.displayName);
  if (normalizedGroup === normalizedDisplay) return false;
  const normalizedPlan = normalizeLabel(item.planLabel);
  if (normalizedPlan && normalizedGroup === `${normalizedDisplay} ${normalizedPlan}`) {
    return false;
  }
  return true;
}

/** Resolves display label and non-redundant note for a balance entry (avoids duplicate `Credits Credits`). */
export function formatBalanceMeta(balance: QuotaBalanceSnapshot): {
  label: string;
  note: string | null;
} {
  const normalizedCurrency = normalizeLabel(balance.currency);
  const label = normalizedCurrency === 'credits' ? 'Credits' : '余额';
  const rawNote = balance.note?.trim() ?? '';
  const normalizedNote = normalizeLabel(rawNote);
  if (
    !rawNote
    || normalizedNote === normalizeLabel(label)
    || normalizedNote === normalizedCurrency
  ) {
    return { label, note: null };
  }
  return { label, note: rawNote };
}

/** Formats a snapshot update timestamp into a compact relative label (`刚刚`, `2m 前`, `1h 前`). */
export function formatRelativeUpdatedAt(
  isoString: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!isoString) return '';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '';

  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;

  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h 前`;

  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}天前`;
}

/** Extracts a safe display host from an endpoint URL (never shows query params or credentials). */
export function formatEndpointHost(endpoint: string | null | undefined): string | null {
  if (!endpoint) return null;
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return /^https?:$/.test(parsed.protocol) ? parsed.host || null : null;
  } catch {
    return null;
  }
}

/** Localizes common English quota group description prefixes into concise Chinese. */
export function formatQuotaGroupDescription(description: string | null | undefined): string | null {
  const trimmed = description?.trim() ?? '';
  if (!trimmed) return null;
  if (/^Models within this group:\s*/i.test(trimmed)) {
    return trimmed.replace(/^Models within this group:\s*/i, '该分组包含模型：');
  }
  if (/^Models in this group:\s*/i.test(trimmed)) {
    return trimmed.replace(/^Models in this group:\s*/i, '该分组包含模型：');
  }
  return trimmed;
}

/** Sorts provider snapshots canonically: Codex -> AGY -> Claude -> OpenCode -> Pi -> Gemini CLI, local node first. */
export function sortQuotaItems(items: ProviderQuotaSnapshot[]): ProviderQuotaSnapshot[] {
  return [...items].sort((a, b) => {
    const orderA = QUOTA_PROVIDER_ORDER.indexOf(a.provider);
    const orderB = QUOTA_PROVIDER_ORDER.indexOf(b.provider);
    if (orderA !== orderB) return orderA - orderB;

    const remoteA = isRemoteNode(a.nodeId) ? 1 : 0;
    const remoteB = isRemoteNode(b.nodeId) ? 1 : 0;
    if (remoteA !== remoteB) return remoteA - remoteB;

    return (a.nodeName || '').localeCompare(b.nodeName || '');
  });
}
