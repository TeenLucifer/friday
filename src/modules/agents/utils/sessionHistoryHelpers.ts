import {
  AgentProviderSwitchError,
  formatServiceTierLabel,
  isAcceleratedServiceTier,
  normalizeSessionHistoryList,
  type AgentSessionHistoryEntry,
  type SupportedAgentProvider,
} from '@/modules/agents/types';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { clearAvailableProvidersCache } from '@/shared/providerProbesStore';
import { normalizePeerId } from '@/shared/nodeRouting';
import { getProviderDisplayLabel, type FridaySelectOption } from '@/shared/ui';

/** Error state blocking silent new-session fallback when history lookup fails or a selected cached session disappears mid-flow. */
export type HistoryErrorState = {
  message: string;
  /** When set, only applies while this target engine remains selected (cleared on switching to another engine). */
  scopedProvider?: SupportedAgentProvider;
};

/** Tracks the user's or auto-locked history selection for the current target engine. */
export type SelectedHistoryChoice =
  | { kind: 'auto' }
  | { kind: 'history'; id: string }
  | { kind: 'new'; explicit: boolean };

export type CachedSessionHistory = {
  entries: AgentSessionHistoryEntry[];
  provider: string;
  sessionId: string | null;
  updatedAt: string;
  cachedAt: number;
};

const MAX_HISTORY_PREVIEW_CHARS = 36;

// Module-level per-(node, agent, targetProvider) session-history cache stamped by `(provider, sessionId, updatedAt)`
// so switching back to a previously inspected target engine renders immediately while silently refreshing.
const sessionHistoryCacheByAgentProvider = new Map<string, CachedSessionHistory>();

export function getHistoryCacheKey(
  nodeId: string,
  agentId: string,
  targetProvider: SupportedAgentProvider | '__all__',
): string {
  return `${nodeId}:${agentId}:${targetProvider}`;
}

export function getCachedSessionHistory(key: string): CachedSessionHistory | undefined {
  return sessionHistoryCacheByAgentProvider.get(key);
}

export function setCachedSessionHistory(key: string, snapshot: CachedSessionHistory): void {
  sessionHistoryCacheByAgentProvider.set(key, snapshot);
}

export function invalidateAgentHistoryCache(nodeId: string, agentId: string): void {
  const prefix = `${nodeId}:${agentId}:`;
  for (const key of sessionHistoryCacheByAgentProvider.keys()) {
    if (key.startsWith(prefix)) {
      sessionHistoryCacheByAgentProvider.delete(key);
    }
  }
}

export function clearSessionHistoryCache(): void {
  sessionHistoryCacheByAgentProvider.clear();
}

/** Test-only helper to clear the per-node probe cache and per-agent history cache between unit tests. */
export function __resetAvailableProvidersCacheForTests(): void {
  clearAvailableProvidersCache();
  clearSessionHistoryCache();
}

export function getSwitchErrorMessage(err: unknown): string {
  if (err instanceof AgentProviderSwitchError) {
    if (err.code === 'AGENT_SWITCH_IN_PROGRESS') {
      return '该成员正在执行另一次引擎切换，请稍后再试';
    }
    if (err.code === 'AGENT_OWNER_NODE_OFFLINE') {
      return '所属节点已离线，无法完成引擎切换';
    }
    if (err.code === 'PROVIDER_NOT_INSTALLED') {
      return '目标节点未安装所选 CLI 引擎，请刷新检测后重试';
    }
    if (err.code === 'SAME_PROVIDER') {
      return '目标引擎与当前引擎一致，无需切换';
    }
    if (err.code === 'SAME_SESSION') {
      return err.message || '目标历史会话与当前会话一致，无需切换';
    }
    if (err.code === 'INVALID_RESUME_HISTORY_ID') {
      return err.message || '无效的历史会话记录，请重新选择';
    }
    if (err.code === 'AGENT_RESUME_UNAVAILABLE') {
      return err.message || '上次会话已失效或无法恢复，请重试或明确选择新建会话';
    }
    if (err.code === 'AGENT_HANDOFF_SOURCE_UNREADABLE') {
      return err.message || '无法读取刚切出的会话正文，已保留原会话。请恢复原文后重试。';
    }
    if (err.code === 'AGENT_SESSION_CHANGED') {
      return err.message || '会话已变更，请刷新后重试';
    }
    if (err.code === 'AGENT_BUSY' || err.code === 'AGENT_BUSY_CONFIRM_REQUIRED' || err.status === 409) {
      return err.message || '该成员正在处理任务，完成后可切换';
    }
    return err.message || '引擎切换失败，请重试';
  }
  const maybeApiErr = err as { status?: number; code?: string; message?: string } | null;
  if (maybeApiErr?.status === 409 || maybeApiErr?.code === 'AGENT_BUSY') {
    return maybeApiErr.message || '该成员正在处理任务，完成后可切换';
  }
  return err instanceof Error ? err.message : '引擎切换失败，请重试';
}

/**
 * Strictly parses a `GET /api/agents/:id/session-history` payload for engine switching.
 * Returns `null` when the payload lacks a valid `history` array or contains malformed elements
 * (e.g. `[null]`, `[{}]`, or missing required `id`/`provider`) so the UI never silently mistakes
 * a broken response for "no resumable history".
 */
export function parseSessionHistoryForSwitch(payload: unknown): AgentSessionHistoryEntry[] | null {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;

  const rawList: unknown[] | null = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { history?: unknown }).history)
      ? (body as { history: unknown[] }).history
      : null;
  if (!rawList) {
    return null;
  }
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) {
      return null;
    }
    if (typeof rec.provider !== 'string' || !rec.provider.trim()) {
      return null;
    }
  }
  const normalized = normalizeSessionHistoryList(payload);
  if (rawList.length > 0 && normalized.length !== rawList.length) {
    return null;
  }
  return normalized;
}

/** Filters backend-verified (`canResume === true`) history records matching `(node, agent, targetProvider)` in server order, deduplicated by history ID and native session ID. */
export function filterResumableEntries(
  entries: readonly AgentSessionHistoryEntry[],
  targetProvider: SupportedAgentProvider | null,
  agentId: string,
  targetNode: string,
  selfPeerId?: string,
): AgentSessionHistoryEntry[] {
  if (!targetProvider) return [];
  const result: AgentSessionHistoryEntry[] = [];
  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();
  for (const entry of entries) {
    if (entry.canResume !== true) continue;
    if (entry.provider.trim().toLowerCase() !== targetProvider) continue;
    if (entry.agentId && entry.agentId !== agentId) continue;
    if (entry.nodeId && normalizePeerId(entry.nodeId, selfPeerId) !== targetNode) continue;
    const cleanId = entry.id.trim();
    const cleanSessionId = entry.sessionId?.trim() || '';
    if (!cleanId || !cleanSessionId) continue;
    const normSession = cleanSessionId.toLowerCase();
    if (seenIds.has(cleanId) || seenSessions.has(normSession)) continue;
    seenIds.add(cleanId);
    seenSessions.add(normSession);
    result.push(entry);
  }
  return result;
}

/**
 * Normalizes all-engine (or single-engine) history entries for the interactive history panel:
 * preserves both resumable (`canResume === true`) and non-resumable (`canResume === false`)
 * items for `(node, agent)`, deduplicated by history ID and `(provider, sessionId)`, while
 * excluding the currently active `(currentProvider, currentSessionId)` which is shown separately.
 */
export function filterPanelHistoryEntries(
  entries: readonly AgentSessionHistoryEntry[],
  options: {
    agentId: string;
    targetNode: string;
    selfPeerId?: string;
    currentProvider?: string | null;
    currentSessionId?: string | null;
    providerFilter?: SupportedAgentProvider | null;
  },
): AgentSessionHistoryEntry[] {
  const {
    agentId,
    targetNode,
    selfPeerId,
    currentProvider,
    currentSessionId,
    providerFilter = null,
  } = options;
  const normCurrentProvider = (currentProvider ?? '').trim().toLowerCase();
  const normCurrentSession = (currentSessionId ?? '').trim().toLowerCase();
  const result: AgentSessionHistoryEntry[] = [];
  const seenIds = new Set<string>();
  const seenProviderSessions = new Set<string>();

  for (const entry of entries) {
    const entryProvider = entry.provider.trim().toLowerCase();
    if (providerFilter && entryProvider !== providerFilter) continue;
    if (entry.agentId && entry.agentId !== agentId) continue;
    if (entry.nodeId && normalizePeerId(entry.nodeId, selfPeerId) !== targetNode) continue;
    const cleanId = entry.id.trim();
    if (!cleanId || seenIds.has(cleanId)) continue;
    const cleanSessionId = entry.sessionId?.trim() || '';
    const normSession = cleanSessionId.toLowerCase();
    if (normCurrentSession && normSession === normCurrentSession && entryProvider === normCurrentProvider) {
      continue;
    }
    if (normSession) {
      const pairKey = `${entryProvider}:${normSession}`;
      if (seenProviderSessions.has(pairKey)) continue;
      seenProviderSessions.add(pairKey);
    }
    seenIds.add(cleanId);
    result.push(entry);
  }
  return result;
}

export function formatHistoryPreviewTitle(entry: Pick<AgentSessionHistoryEntry, 'preview'>): string {
  return sanitizeHistoryPreviewText(entry.preview) || '未命名会话';
}

export function formatHistoryShortTime(iso: string): string {
  return formatHistoryDateParts(iso).base;
}

/** Formats a session's remembered `model` and `reasoningEffort` into a concise single-line label (e.g. `gpt-5.4 · high`). */
export function formatHistoryModelSummary(
  model?: string | null,
  reasoningEffort?: string | null,
): string {
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  return [cleanModel, cleanEffort].filter(Boolean).join(' · ');
}

export function matchesHistoryEntrySearch(
  entry: Pick<
    AgentSessionHistoryEntry,
    'id' | 'provider' | 'sessionId' | 'preview' | 'unavailableReason' | 'model' | 'reasoningEffort'
  > & { serviceTier?: string | null },
  rawQuery: string,
): boolean {
  const q = rawQuery.trim();
  if (!q) return true;
  const shortId = shortSessionCode(entry.sessionId, entry.id);
  const acceleratedTierLabel = isAcceleratedServiceTier(entry.serviceTier)
    ? formatServiceTierLabel(entry.serviceTier)
    : null;
  return matchesAnyFuzzyField(
    [
      entry.preview,
      entry.sessionId,
      shortId,
      entry.id,
      entry.provider,
      getProviderDisplayLabel(entry.provider),
      entry.model,
      entry.reasoningEffort,
      entry.serviceTier,
      acceleratedTierLabel,
      entry.unavailableReason,
    ],
    q,
  );
}

function sanitizeHistoryPreviewText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += ' ';
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    cleaned += raw[i];
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= MAX_HISTORY_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_HISTORY_PREVIEW_CHARS)}…`;
}

function formatHistoryDateParts(iso: string): {
  valid: boolean;
  base: string;
  withSeconds: string;
} {
  if (!iso) return { valid: false, base: '时间未知', withSeconds: '时间未知' };
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { valid: false, base: '时间未知', withSeconds: '时间未知' };
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const currentYear = new Date().getFullYear();
  const datePrefix = year === currentYear
    ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    : `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const hms = `${hm}:${pad(date.getSeconds())}`;
  return {
    valid: true,
    base: `${datePrefix} ${hm}`,
    withSeconds: `${datePrefix} ${hms}`,
  };
}

export function shortSessionCode(sessionId?: string | null, fallback = ''): string {
  // Use trailing alphanumeric chars because UUIDv7 IDs created close together share leading timestamp bits.
  const compact = sessionId?.replace(/[^a-zA-Z0-9]/g, '') || '';
  if (compact.length >= 6) return compact.slice(-6).toLowerCase();
  if (compact.length > 0) return compact.toLowerCase();
  return fallback;
}

/** Formats the read-only same-engine Row 2 session label. */
export function formatCurrentSessionLabel(sessionId?: string | null): string {
  const shortId = shortSessionCode(sessionId);
  return shortId ? `当前会话 · ${shortId}` : '当前会话（未启动）';
}

/**
 * Formats dropdown options so both collapsed trigger and expanded rows show date/time, topic,
 * and deterministic disambiguation for missing or duplicate topics.
 * Disambiguator short codes are placed immediately after date/time and BEFORE the topic so long
 * topics truncated by the collapsed trigger never hide the distinguishing code.
 */
export function buildResumableHistoryOptions(entries: readonly AgentSessionHistoryEntry[]): FridaySelectOption[] {
  const items = entries.map((entry) => ({
    entry,
    topic: sanitizeHistoryPreviewText(entry.preview),
    time: formatHistoryDateParts(entry.endedAt),
    shortTag: shortSessionCode(entry.sessionId, entry.id),
  }));

  const baseTimeCounts = new Map<string, number>();
  const topicCounts = new Map<string, number>();
  for (const item of items) {
    baseTimeCounts.set(item.time.base, (baseTimeCounts.get(item.time.base) ?? 0) + 1);
    if (item.topic) {
      topicCounts.set(item.topic, (topicCounts.get(item.topic) ?? 0) + 1);
    }
  }

  const draftMeta = items.map((item) => {
    const timeText =
      item.time.valid && (baseTimeCounts.get(item.time.base) ?? 0) > 1
        ? item.time.withSeconds
        : item.time.base;
    if (!item.topic) {
      return {
        timeText,
        label: `${timeText} (${item.shortTag}) · 未命名会话`,
      };
    }
    const isDuplicateTopic = (topicCounts.get(item.topic) ?? 0) > 1;
    return {
      timeText,
      label: isDuplicateTopic
        ? `${timeText} (${item.shortTag}) · ${item.topic}`
        : `${timeText} · ${item.topic}`,
    };
  });

  const labelCounts = new Map<string, number>();
  for (const meta of draftMeta) {
    labelCounts.set(meta.label, (labelCounts.get(meta.label) ?? 0) + 1);
  }

  const historyOptions: FridaySelectOption[] = items.map((item, idx) => {
    const meta = draftMeta[idx]!;
    const finalLabel = (labelCounts.get(meta.label) ?? 0) > 1
      ? `${meta.timeText} (${item.shortTag}/#${item.entry.id}) · ${item.topic || '未命名会话'}`
      : meta.label;
    return {
      value: item.entry.id,
      label: finalLabel,
    };
  });

  return [{ value: '', label: '新建会话' }, ...historyOptions];
}
