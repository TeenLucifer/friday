import { isRemoteNodeId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaProviderId } from '@/shared/types';

export type QuotaBarTone = 'healthy' | 'warning' | 'critical';

const PROVIDER_ORDER: Record<QuotaProviderId, number> = {
  agy: 0,
  codex: 1,
  claude: 2,
};

/** Maps remaining percentage onto color thresholds: >50% healthy, 20-50% warning, <20% critical. */
export function getQuotaBarTone(remainingPercent: number): QuotaBarTone {
  if (!Number.isFinite(remainingPercent)) return 'healthy';
  if (remainingPercent > 50) return 'healthy';
  if (remainingPercent >= 20) return 'warning';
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

/** Sorts provider snapshots canonically: AGY -> Codex -> Claude, local node first. */
export function sortQuotaItems(items: ProviderQuotaSnapshot[]): ProviderQuotaSnapshot[] {
  return [...items].sort((a, b) => {
    const orderA = PROVIDER_ORDER[a.provider] ?? 99;
    const orderB = PROVIDER_ORDER[b.provider] ?? 99;
    if (orderA !== orderB) return orderA - orderB;

    const remoteA = isRemoteNodeId(a.nodeId) ? 1 : 0;
    const remoteB = isRemoteNodeId(b.nodeId) ? 1 : 0;
    if (remoteA !== remoteB) return remoteA - remoteB;

    return (a.nodeName || '').localeCompare(b.nodeName || '');
  });
}
