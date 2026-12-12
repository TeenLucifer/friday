import { isRemoteNode } from '@/shared/nodeRouting';
import type {
  ProviderQuotaSnapshot,
  QuotaBalanceSnapshot,
  QuotaProviderId,
} from '@/shared/types';

export type QuotaBarTone = 'healthy' | 'warning' | 'critical';

const PROVIDER_ORDER: Record<QuotaProviderId, number> = {
  agy: 0,
  codex: 1,
  claude: 2,
  opencode: 3,
  pi: 4,
  gemini: 5,
};

export const SUPPORTED_QUOTA_AGENTS = [
  'AGY',
  'Codex',
  'Claude Code',
  'OpenCode',
  'Pi',
  'Gemini CLI',
] as const;

/** Returns true when a snapshot carries actual quota windows or balance figures. */
export function hasEffectiveQuotaData(item: ProviderQuotaSnapshot): boolean {
  const hasWindows = Array.isArray(item.groups) && item.groups.some((group) => group.windows.length > 0);
  const hasBalances = Array.isArray(item.balances) && item.balances.length > 0;
  return hasWindows || hasBalances;
}

/** Displays installed providers (or snapshots carrying effective quota/balance data) and hides uninstalled empty cards. */
export function shouldDisplayQuotaCard(item: ProviderQuotaSnapshot): boolean {
  return item.installed || hasEffectiveQuotaData(item);
}

/** Returns responsive grid classes sized cleanly for 1, 2, or 3+ cards so cards never stretch awkwardly. */
export function getQuotaGridClassName(cardCount: number): string {
  if (cardCount <= 1) {
    return 'grid grid-cols-1 items-stretch gap-4 max-w-lg';
  }
  if (cardCount === 2) {
    return 'grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2 max-w-4xl';
  }
  return 'grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2 xl:grid-cols-3';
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
    return parsed.host || trimmed;
  } catch {
    return trimmed.split('?')[0] || trimmed;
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

/** Sorts provider snapshots canonically: AGY -> Codex -> Claude -> OpenCode -> Pi -> Gemini CLI, local node first. */
export function sortQuotaItems(items: ProviderQuotaSnapshot[]): ProviderQuotaSnapshot[] {
  return [...items].sort((a, b) => {
    const orderA = PROVIDER_ORDER[a.provider] ?? 99;
    const orderB = PROVIDER_ORDER[b.provider] ?? 99;
    if (orderA !== orderB) return orderA - orderB;

    const remoteA = isRemoteNode(a.nodeId) ? 1 : 0;
    const remoteB = isRemoteNode(b.nodeId) ? 1 : 0;
    if (remoteA !== remoteB) return remoteA - remoteB;

    return (a.nodeName || '').localeCompare(b.nodeName || '');
  });
}
