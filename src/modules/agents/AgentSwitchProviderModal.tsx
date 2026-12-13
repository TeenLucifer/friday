import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowLeftRight, Check, RefreshCw, WifiOff } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AgentProviderSwitchError,
  isAgentBusyConfirmError,
  normalizeProviderProbeList,
  normalizeSessionHistoryList,
  type AgentProviderProbeWithModels,
  type AgentRecord,
  type AgentSessionHistoryEntry,
  type SupportedAgentProvider,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
} from '@/modules/agents/types';
import { submitSwitchAgentProvider } from '@/modules/agents/utils/switchProviderApi';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  FridaySelect,
  getProviderDisplayLabel,
  LLM_PROVIDER_DISPLAY_META,
  LLMProviderLogo,
  MANAGED_AGENT_PROVIDER_ORDER,
  PixelCloseIcon,
  type FridaySelectOption,
} from '@/shared/ui';

export type AgentSwitchProviderModalProps = {
  open: boolean;
  agent: AgentRecord;
  /** Retained for caller compatibility; v3.5.1 always triggers automatic silent background handoff. */
  isOnlineOrBusy?: boolean;
  onClose: () => void;
  onSwitched?: (result: SwitchAgentProviderResult) => void;
};

function getSwitchErrorMessage(err: unknown): string {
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
    return err.message || '引擎切换失败，请重试';
  }
  return err instanceof Error ? err.message : '引擎切换失败，请重试';
}

/** Error state blocking silent new-session fallback when history lookup fails or a selected cached session disappears mid-flow. */
type HistoryErrorState = {
  message: string;
  /** When set, only applies while this target engine remains selected (cleared on switching to another engine). */
  scopedProvider?: SupportedAgentProvider;
};

/** Tracks the user's or auto-locked history selection for the current target engine. */
type SelectedHistoryChoice =
  | { kind: 'auto' }
  | { kind: 'history'; id: string }
  | { kind: 'new'; explicit: boolean };

const MAX_HISTORY_PREVIEW_CHARS = 36;

/**
 * Strictly parses a `GET /api/agents/:id/session-history` payload for the switch-engine modal.
 * Returns `null` when the payload lacks a valid `history` array or contains malformed elements
 * (e.g. `[null]`, `[{}]`, or missing required `id`/`provider`) so the modal never silently mistakes
 * a broken response for "no resumable history".
 */
function parseSessionHistoryForSwitch(payload: unknown): AgentSessionHistoryEntry[] | null {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;

  const rawList: unknown[] | null = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { history?: unknown }).history)
      ? ((body as { history: unknown[] }).history)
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
function filterResumableEntries(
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

function shortSessionTag(entry: Pick<AgentSessionHistoryEntry, 'id' | 'sessionId'>): string {
  // Use trailing alphanumeric chars because UUIDv7 IDs created close together share leading timestamp bits.
  const compact = entry.sessionId?.replace(/[^a-zA-Z0-9]/g, '') || '';
  if (compact.length >= 6) return compact.slice(-6).toLowerCase();
  if (compact.length > 0) return compact.toLowerCase();
  return entry.id;
}

/**
 * Formats dropdown options so both collapsed trigger and expanded rows show date/time, topic,
 * and deterministic disambiguation for missing or duplicate topics.
 * Disambiguator short codes are placed immediately after date/time and BEFORE the topic so long
 * topics truncated by the collapsed trigger never hide the distinguishing code.
 */
function buildResumableHistoryOptions(entries: readonly AgentSessionHistoryEntry[]): FridaySelectOption[] {
  const items = entries.map((entry) => ({
    entry,
    topic: sanitizeHistoryPreviewText(entry.preview),
    time: formatHistoryDateParts(entry.endedAt),
    shortTag: shortSessionTag(entry),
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

type BusyConfirmSnapshot = {
  message: string;
  provider: SupportedAgentProvider;
  model: string;
  reasoningEffort: string;
  resumeHistoryId: string | null;
};

type CachedProviderProbes = {
  probes: AgentProviderProbeWithModels[];
  cachedAt: number;
};

type CachedSessionHistory = {
  entries: AgentSessionHistoryEntry[];
  provider: string;
  sessionId: string | null;
  updatedAt: string;
  cachedAt: number;
};

// Module-level per-node probe cache so reopening the switch-engine modal renders cached
// engines & model dropdowns immediately while silently refreshing in the background.
const availableProvidersCacheByNode = new Map<string, CachedProviderProbes>();

// Module-level per-(node, agent, targetProvider) session-history cache stamped by `(provider, sessionId, updatedAt)` so
// reopening the modal for the unchanged agent renders immediately while silently refreshing.
const sessionHistoryCacheByAgentProvider = new Map<string, CachedSessionHistory>();

function getHistoryCacheKey(nodeId: string, agentId: string, targetProvider: SupportedAgentProvider): string {
  return `${nodeId}:${agentId}:${targetProvider}`;
}

function invalidateAgentHistoryCache(nodeId: string, agentId: string): void {
  const prefix = `${nodeId}:${agentId}:`;
  for (const key of sessionHistoryCacheByAgentProvider.keys()) {
    if (key.startsWith(prefix)) {
      sessionHistoryCacheByAgentProvider.delete(key);
    }
  }
}

/** Test-only helper to clear the per-node probe cache and per-agent history cache between unit tests. */
export function __resetAvailableProvidersCacheForTests(): void {
  availableProvidersCacheByNode.clear();
  sessionHistoryCacheByAgentProvider.clear();
}

/** Used by `AgentDetailDrawer` to hot-swap an Agent's coding CLI engine with automatic silent handoff, optional resume of the target engine's last valid session, and 409 busy confirmation. */
export default function AgentSwitchProviderModal({
  open,
  agent,
  onClose,
  onSwitched,
}: AgentSwitchProviderModalProps) {
  const agentsCtx = useAgentsOptional();
  const { nodes, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const targetNode = normalizePeerId(agent.nodeId, selfPeerId);
  const nodeOffline = useMemo(() => {
    if (typeof contextIsNodeOffline === 'function') {
      return contextIsNodeOffline(targetNode);
    }
    const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === targetNode);
    return Boolean(matched && !matched.isLocal && matched.status !== 'online');
  }, [contextIsNodeOffline, nodes, selfPeerId, targetNode]);

  const currentProvider = (agent.provider ?? 'agy').trim().toLowerCase();

  const [probes, setProbes] = useState<AgentProviderProbeWithModels[]>([]);
  const probesRef = useRef<AgentProviderProbeWithModels[]>(probes);
  probesRef.current = probes;
  const [loadingProbes, setLoadingProbes] = useState(false);
  const [silentRefreshing, setSilentRefreshing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [targetProvider, setTargetProvider] = useState<SupportedAgentProvider | null>(null);
  const targetProviderRef = useRef<SupportedAgentProvider | null>(targetProvider);
  targetProviderRef.current = targetProvider;
  const [targetModel, setTargetModel] = useState<string>('');
  const [targetReasoningEffort, setTargetReasoningEffort] = useState<string>('');
  // Archived session-history entries for the selected target engine, used to populate the `历史会话` dropdown.
  const [sessionHistory, setSessionHistory] = useState<AgentSessionHistoryEntry[]>([]);
  const sessionHistoryRef = useRef<AgentSessionHistoryEntry[]>([]);
  // Key (`nodeId:agentId:targetProvider`) of the currently loaded history snapshot so switching engines
  // immediately treats history as pending until the new target engine's response arrives.
  const [loadedHistoryKey, setLoadedHistoryKey] = useState<string | null>(null);
  // True while an initial, per-engine, or manual session-history fetch is in flight; disables submission to prevent racing past history defaults.
  const [loadingHistory, setLoadingHistory] = useState(false);
  // True while a warm-cache background session-history refresh is in flight; keeps cached UI visible while blocking submit until freshness is verified.
  const [silentRefreshingHistory, setSilentRefreshingHistory] = useState(false);
  // Non-null when session-history lookup failed or a selected cached session disappeared mid-flow; blocks silent new-session submission.
  const [historyError, setHistoryError] = useState<HistoryErrorState | null>(null);
  // Explicit user opt-in to create a fresh session despite a history error; resets on engine switch, refresh, or reopen.
  const [confirmedNewOnHistoryError, setConfirmedNewOnHistoryError] = useState(false);
  // Locked or user-selected history choice for the current target engine; preserved across same-target refresh/retry and reset only on target switch/reopen.
  const [selectedHistoryChoice, setSelectedHistoryChoice] = useState<SelectedHistoryChoice>({ kind: 'auto' });
  const selectedHistoryChoiceRef = useRef<SelectedHistoryChoice>({ kind: 'auto' });
  const [submitting, setSubmitting] = useState(false);
  const [busyConfirm, setBusyConfirm] = useState<BusyConfirmSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Marks when the current error came from a resume attempt so the alert clarifies no silent fallback occurred.
  const [resumeFailedHint, setResumeFailedHint] = useState(false);

  const probeSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const submitSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const openIdentityRef = useRef<string | null>(null);
  const lastRequestedHistoryProviderRef = useRef<SupportedAgentProvider | null>(null);

  const loadSessionHistory = useCallback(
    async (forProvider: SupportedAgentProvider, options?: { silent?: boolean }) => {
      const silent = Boolean(options?.silent);
      if (nodeOffline) {
        setLoadingHistory(false);
        setSilentRefreshingHistory(false);
        return;
      }
      const seq = ++historySeqRef.current;
      lastRequestedHistoryProviderRef.current = forProvider;
      const expectedAgentId = agent.id;
      const expectedNode = targetNode;
      const expectedProvider = currentProvider;
      const expectedSessionId = agent.sessionId ?? null;
      const expectedUpdatedAt = agent.updatedAt ?? '';
      const cacheKey = getHistoryCacheKey(expectedNode, expectedAgentId, forProvider);
      if (silent) {
        setSilentRefreshingHistory(true);
      } else {
        setSilentRefreshingHistory(false);
        setLoadingHistory(true);
        setHistoryError(null);
        setConfirmedNewOnHistoryError(false);
      }
      const failHistoryLoad = (message: string) => {
        sessionHistoryRef.current = [];
        setSessionHistory([]);
        setLoadedHistoryKey(cacheKey);
        setBusyConfirm(null);
        setConfirmedNewOnHistoryError(false);
        setHistoryError({ message, scopedProvider: forProvider });
      };
      try {
        const response = await api.agents.sessionHistory(
          expectedAgentId,
          isLocalNode(expectedNode, selfPeerId) ? undefined : expectedNode,
          { provider: forProvider },
        );
        if (historySeqRef.current !== seq) return;
        if (!response?.ok) {
          failHistoryLoad(`检测历史会话失败（HTTP ${response?.status ?? 'ERR'}），无法确认是否有可续接记录。`);
          return;
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          if (historySeqRef.current !== seq) return;
          failHistoryLoad('解析历史会话响应失败，无法确认是否有可续接记录。');
          return;
        }
        if (historySeqRef.current !== seq) return;
        const normalized = parseSessionHistoryForSwitch(payload);
        if (normalized === null) {
          failHistoryLoad('历史会话响应格式异常，无法确认是否有可续接记录。');
          return;
        }
        sessionHistoryCacheByAgentProvider.set(cacheKey, {
          entries: normalized,
          provider: expectedProvider,
          sessionId: expectedSessionId,
          updatedAt: expectedUpdatedAt,
          cachedAt: Date.now(),
        });
        const nextEntries = filterResumableEntries(normalized, forProvider, expectedAgentId, expectedNode, selfPeerId);
        const prevChoice = selectedHistoryChoiceRef.current;
        sessionHistoryRef.current = normalized;
        setSessionHistory(normalized);
        setLoadedHistoryKey(cacheKey);
        if (prevChoice.kind === 'history') {
          if (nextEntries.some((entry) => entry.id === prevChoice.id)) {
            setHistoryError(null);
            setConfirmedNewOnHistoryError(false);
          } else {
            // Locked or user-selected history ID disappeared on refresh/retry: keep stale selection
            // (renders `请重新选择历史会话`), clear any stale 409, and block submission without
            // silently falling back to the 1st item or creating a new session.
            setBusyConfirm(null);
            setConfirmedNewOnHistoryError(false);
            setHistoryError({
              message:
                nextEntries.length > 0
                  ? '当前选中的历史会话已失效或不可恢复，请重新选择其他历史会话或明确新建会话。'
                  : '目标引擎上次可续接会话已失效或不可恢复，未自动按新建处理。',
              scopedProvider: forProvider,
            });
          }
        } else if (prevChoice.kind === 'new' && prevChoice.explicit) {
          // Preserve user's explicit `新建会话` selection across refresh, retry, and silent refresh.
          setHistoryError(null);
          setConfirmedNewOnHistoryError(false);
        } else {
          // Initial load (`auto`) or auto-empty (`new` with explicit: false): lock to latest concrete entry if available.
          const nextChoice: SelectedHistoryChoice = nextEntries[0]
            ? { kind: 'history', id: nextEntries[0].id }
            : { kind: 'new', explicit: false };
          selectedHistoryChoiceRef.current = nextChoice;
          setSelectedHistoryChoice(nextChoice);
          setHistoryError(null);
          setConfirmedNewOnHistoryError(false);
        }
      } catch (err) {
        if (historySeqRef.current !== seq) return;
        const detail = err instanceof Error && err.message ? `（${err.message}）` : '';
        failHistoryLoad(`检测历史会话失败${detail}，无法确认是否有可续接记录。`);
      } finally {
        if (historySeqRef.current === seq) {
          if (silent) {
            setSilentRefreshingHistory(false);
          } else {
            setLoadingHistory(false);
          }
        }
      }
    },
    [agent.id, agent.sessionId, agent.updatedAt, currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  const loadSessionHistoryForTarget = useCallback(
    (forProvider: SupportedAgentProvider, options?: { forceFresh?: boolean }) => {
      if (nodeOffline) {
        setLoadingHistory(false);
        setSilentRefreshingHistory(false);
        return;
      }
      const cacheKey = getHistoryCacheKey(targetNode, agent.id, forProvider);
      const cachedHistory = !options?.forceFresh ? sessionHistoryCacheByAgentProvider.get(cacheKey) : undefined;
      const currentSessionId = agent.sessionId ?? null;
      const currentUpdatedAt = agent.updatedAt ?? '';
      if (
        cachedHistory
        && cachedHistory.provider === currentProvider
        && cachedHistory.sessionId === currentSessionId
        && cachedHistory.updatedAt === currentUpdatedAt
      ) {
        sessionHistoryRef.current = cachedHistory.entries;
        setSessionHistory(cachedHistory.entries);
        setLoadedHistoryKey(cacheKey);
        setLoadingHistory(false);
        setHistoryError(null);
        setConfirmedNewOnHistoryError(false);
        if (selectedHistoryChoiceRef.current.kind === 'auto') {
          const cachedResumable = filterResumableEntries(
            cachedHistory.entries,
            forProvider,
            agent.id,
            targetNode,
            selfPeerId,
          );
          const lockedChoice: SelectedHistoryChoice = cachedResumable[0]
            ? { kind: 'history', id: cachedResumable[0].id }
            : { kind: 'new', explicit: false };
          selectedHistoryChoiceRef.current = lockedChoice;
          setSelectedHistoryChoice(lockedChoice);
        }
        void loadSessionHistory(forProvider, { silent: true });
      } else {
        sessionHistoryRef.current = [];
        setSessionHistory([]);
        setLoadedHistoryKey(null);
        void loadSessionHistory(forProvider, { silent: false });
      }
    },
    [agent.id, agent.sessionId, agent.updatedAt, currentProvider, loadSessionHistory, nodeOffline, selfPeerId, targetNode],
  );

  const loadAvailableProviders = useCallback(
    async (
      refresh = false,
      preferredTarget?: SupportedAgentProvider | null,
      options?: { silent?: boolean },
    ) => {
      const silent = Boolean(options?.silent);
      if (nodeOffline) {
        setLoadingProbes(false);
        setSilentRefreshing(false);
        return;
      }
      const seq = ++probeSeqRef.current;
      if (silent) {
        setSilentRefreshing(true);
      } else {
        setSilentRefreshing(false);
        setLoadingProbes(true);
        setProbeError(null);
        setBusyConfirm(null);
      }
      try {
        const response = await api.providers.available(
          isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
          refresh ? { refresh: true } : undefined,
        );
        if (probeSeqRef.current !== seq) return;
        if (!response?.ok) {
          if (!silent || probesRef.current.length === 0) {
            setProbeError(`检测节点可用引擎失败（HTTP ${response?.status ?? 'ERR'}）`);
          }
          return;
        }
        const payload = await response.json().catch(() => null);
        if (probeSeqRef.current !== seq) return;
        const { probes: normalized } = normalizeProviderProbeList(payload);
        availableProvidersCacheByNode.set(targetNode, {
          probes: normalized,
          cachedAt: Date.now(),
        });
        setProbes(normalized);
        setProbeError(null);

        const usableTargets = normalized.filter(
          (entry) =>
            entry.installed
            && entry.supportsManagedAgent
            && entry.provider !== currentProvider,
        );
        const desiredTarget = preferredTarget ?? targetProviderRef.current;
        if (desiredTarget && usableTargets.some((entry) => entry.provider === desiredTarget)) {
          targetProviderRef.current = desiredTarget;
          setTargetProvider(desiredTarget);
          if (lastRequestedHistoryProviderRef.current !== desiredTarget) {
            loadSessionHistoryForTarget(desiredTarget, { forceFresh: refresh });
          }
        } else {
          const fallbackTarget = usableTargets[0]?.provider ?? null;
          targetProviderRef.current = fallbackTarget;
          setTargetProvider(fallbackTarget);
          setTargetModel('');
          setTargetReasoningEffort('');
          selectedHistoryChoiceRef.current = { kind: 'auto' };
          setSelectedHistoryChoice({ kind: 'auto' });
          setConfirmedNewOnHistoryError(false);
          setHistoryError(null);
          setBusyConfirm(null);
          setErrorMessage(null);
          setResumeFailedHint(false);
          if (fallbackTarget) {
            loadSessionHistoryForTarget(fallbackTarget, { forceFresh: refresh });
          } else {
            historySeqRef.current += 1;
            lastRequestedHistoryProviderRef.current = null;
            sessionHistoryRef.current = [];
            setSessionHistory([]);
            setLoadedHistoryKey(null);
            setLoadingHistory(false);
            setSilentRefreshingHistory(false);
          }
        }
      } catch (err) {
        if (probeSeqRef.current !== seq) return;
        if (!silent || probesRef.current.length === 0) {
          setProbeError(err instanceof Error ? err.message : '无法获取当前节点的引擎列表');
        }
      } finally {
        if (probeSeqRef.current === seq) {
          if (silent) {
            setSilentRefreshing(false);
          } else {
            setLoadingProbes(false);
          }
        }
      }
    },
    [currentProvider, loadSessionHistoryForTarget, nodeOffline, selfPeerId, targetNode],
  );

  // Invalidate any in-flight requests if the modal unmounts directly while open.
  useEffect(() => {
    return () => {
      probeSeqRef.current += 1;
      historySeqRef.current += 1;
      submitSeqRef.current += 1;
    };
  }, []);

  // Initialize form state ONLY on open: false -> true transitions or target (node, agent) identity changes
  // so background live-status updates (alive/busy flips) and our own in-flight provider switch never abort submit or wipe state.
  // When caches hit, render cached engines & history immediately and silently refresh in background.
  useEffect(() => {
    const openIdentity = `${targetNode}:${agent.id}`;
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    const identityChanged = open && wasOpenRef.current && openIdentityRef.current !== openIdentity;
    wasOpenRef.current = open;
    if (justClosed) {
      openIdentityRef.current = null;
      lastRequestedHistoryProviderRef.current = null;
      probeSeqRef.current += 1;
      historySeqRef.current += 1;
      submitSeqRef.current += 1;
      setLoadingProbes(false);
      setSilentRefreshing(false);
      setLoadingHistory(false);
      setSilentRefreshingHistory(false);
      setSubmitting(false);
      return;
    }
    if (!justOpened && !identityChanged) return;
    openIdentityRef.current = openIdentity;
    lastRequestedHistoryProviderRef.current = null;
    submitSeqRef.current += 1;

    setSubmitting(false);
    setBusyConfirm(null);
    setErrorMessage(null);
    setResumeFailedHint(false);
    setProbeError(null);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setTargetModel('');
    setTargetReasoningEffort('');
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setSelectedHistoryChoice({ kind: 'auto' });
    setSilentRefreshingHistory(false);

    if (nodeOffline) {
      probeSeqRef.current += 1;
      historySeqRef.current += 1;
      setProbes([]);
      sessionHistoryRef.current = [];
      setSessionHistory([]);
      setLoadedHistoryKey(null);
      setTargetProvider(null);
      targetProviderRef.current = null;
      setLoadingProbes(false);
      setSilentRefreshing(false);
      setLoadingHistory(false);
      setSilentRefreshingHistory(false);
      return;
    }

    const cachedProbes = availableProvidersCacheByNode.get(targetNode);
    if (cachedProbes && cachedProbes.probes.length > 0) {
      const usableTargets = cachedProbes.probes.filter(
        (entry) =>
          entry.installed
          && entry.supportsManagedAgent
          && entry.provider !== currentProvider,
      );
      const initialTarget = usableTargets[0]?.provider ?? null;
      probesRef.current = cachedProbes.probes;
      setProbes(cachedProbes.probes);
      setTargetProvider(initialTarget);
      targetProviderRef.current = initialTarget;
      setLoadingProbes(false);
      if (initialTarget) {
        loadSessionHistoryForTarget(initialTarget);
      } else {
        sessionHistoryRef.current = [];
        setSessionHistory([]);
        setLoadedHistoryKey(null);
        setLoadingHistory(false);
      }
      void loadAvailableProviders(false, initialTarget, { silent: true });
    } else {
      probesRef.current = [];
      setProbes([]);
      sessionHistoryRef.current = [];
      setSessionHistory([]);
      setLoadedHistoryKey(null);
      setLoadingHistory(false);
      setTargetProvider(null);
      targetProviderRef.current = null;
      setSilentRefreshing(false);
      void loadAvailableProviders(false, null, { silent: false });
    }
  }, [
    agent.id,
    currentProvider,
    loadAvailableProviders,
    loadSessionHistoryForTarget,
    nodeOffline,
    open,
    targetNode,
  ]);

  // Close on Escape when not submitting (yield first Escape to open FridaySelect menus).
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || event.defaultPrevented
        || event.isComposing
        || submitting
        || Boolean(document.querySelector('[data-escape-layer="friday-select"]'))
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, open, submitting]);

  const probeById = useMemo(() => {
    const map = new Map<SupportedAgentProvider, AgentProviderProbeWithModels>();
    for (const entry of probes) {
      map.set(entry.provider, entry);
    }
    return map;
  }, [probes]);

  const candidateTargets = useMemo(() => {
    return MANAGED_AGENT_PROVIDER_ORDER.filter((providerId) => providerId !== currentProvider).map(
      (providerId) => {
        const probe = probeById.get(providerId) ?? null;
        const usable = Boolean(probe && probe.installed && probe.supportsManagedAgent);
        return { provider: providerId, probe, usable };
      },
    );
  }, [currentProvider, probeById]);

  const installedCount = useMemo(
    () => candidateTargets.filter((item) => item.usable).length,
    [candidateTargets],
  );

  const targetModels = useMemo(
    () => (targetProvider ? (probeById.get(targetProvider)?.models ?? []) : []),
    [probeById, targetProvider],
  );

  const selectedTargetModel = useMemo(
    () => (targetModel ? targetModels.find((entry) => entry.id === targetModel) ?? null : null),
    [targetModel, targetModels],
  );

  // Only expose reasoning efforts explicitly supported by the selected model.
  // When model is left on `引擎默认`, keep reasoning effort strictly on `引擎默认` so
  // heterogeneous per-model effort lists (e.g. model A=[low], model B=[high]) never mix or submit mismatched flags.
  const targetSupportedEfforts = useMemo(
    () => (selectedTargetModel ? (selectedTargetModel.supportedReasoningEfforts ?? []) : []),
    [selectedTargetModel],
  );

  const effectiveModel =
    targetModel && targetModels.some((entry) => entry.id === targetModel) ? targetModel : '';
  const effectiveEffort =
    effectiveModel && targetReasoningEffort && targetSupportedEfforts.includes(targetReasoningEffort)
      ? targetReasoningEffort
      : '';

  const currentHistoryKey =
    open && !nodeOffline && targetProvider
      ? getHistoryCacheKey(targetNode, agent.id, targetProvider)
      : null;

  // Guard against any 1-frame stale history bleed when switching target engines before the new request starts/finishes.
  const isHistoryPendingForTarget = Boolean(
    currentHistoryKey && (loadingHistory || loadedHistoryKey !== currentHistoryKey),
  );

  // Backend-verified resumable history entries strictly belonging to the currently selected target engine.
  const resumableEntriesForTarget = useMemo<AgentSessionHistoryEntry[]>(() => {
    if (nodeOffline || !currentHistoryKey || loadedHistoryKey !== currentHistoryKey) return [];
    return filterResumableEntries(sessionHistory, targetProvider, agent.id, targetNode, selfPeerId);
  }, [agent.id, currentHistoryKey, loadedHistoryKey, nodeOffline, selfPeerId, sessionHistory, targetNode, targetProvider]);

  const activeHistoryError =
    historyError && (!historyError.scopedProvider || historyError.scopedProvider === targetProvider)
      ? historyError
      : null;

  const historyBlocksSubmit = Boolean(activeHistoryError && !confirmedNewOnHistoryError);

  const effectiveSelectedHistoryValue = useMemo(() => {
    if (isHistoryPendingForTarget) return '';
    if (activeHistoryError && confirmedNewOnHistoryError) return '';
    if (selectedHistoryChoice.kind === 'new') return '';
    if (selectedHistoryChoice.kind === 'history') {
      return resumableEntriesForTarget.some((entry) => entry.id === selectedHistoryChoice.id)
        ? selectedHistoryChoice.id
        : '__stale__';
    }
    return resumableEntriesForTarget[0]?.id ?? '';
  }, [
    activeHistoryError,
    confirmedNewOnHistoryError,
    isHistoryPendingForTarget,
    resumableEntriesForTarget,
    selectedHistoryChoice,
  ]);

  const effectiveResumeHistoryId =
    !isHistoryPendingForTarget && effectiveSelectedHistoryValue && effectiveSelectedHistoryValue !== '__stale__'
      ? effectiveSelectedHistoryValue
      : null;

  const activeBusyConfirm = useMemo(() => {
    if (
      !busyConfirm
      || !targetProvider
      || loadingProbes
      || isHistoryPendingForTarget
      || silentRefreshingHistory
      || historyBlocksSubmit
    ) {
      return null;
    }
    if (
      busyConfirm.provider !== targetProvider
      || busyConfirm.model !== effectiveModel
      || busyConfirm.reasoningEffort !== effectiveEffort
      || busyConfirm.resumeHistoryId !== effectiveResumeHistoryId
    ) {
      return null;
    }
    return busyConfirm;
  }, [
    busyConfirm,
    effectiveEffort,
    effectiveModel,
    effectiveResumeHistoryId,
    historyBlocksSubmit,
    isHistoryPendingForTarget,
    loadingProbes,
    silentRefreshingHistory,
    targetProvider,
  ]);

  const targetModelOptions = useMemo<readonly FridaySelectOption[]>(() => {
    if (loadingProbes) {
      return [{ value: '', label: '检测中…' }];
    }
    return [
      { value: '', label: '引擎默认' },
      ...targetModels.map((entry) => ({
        value: entry.id,
        label: entry.label?.trim() || entry.id,
      })),
    ];
  }, [loadingProbes, targetModels]);

  const targetEffortOptions = useMemo<readonly FridaySelectOption[]>(() => {
    if (loadingProbes) {
      return [{ value: '', label: '检测中…' }];
    }
    return [
      { value: '', label: '引擎默认' },
      ...targetSupportedEfforts.map((effort) => ({
        value: effort,
        label: effort,
      })),
    ];
  }, [loadingProbes, targetSupportedEfforts]);

  const targetHistoryOptions = useMemo<readonly FridaySelectOption[]>(() => {
    if (loadingProbes || isHistoryPendingForTarget) {
      return [{ value: '', label: '检测中…' }];
    }
    return buildResumableHistoryOptions(resumableEntriesForTarget);
  }, [isHistoryPendingForTarget, loadingProbes, resumableEntriesForTarget]);

  const handleManualRefresh = () => {
    setBusyConfirm(null);
    setErrorMessage(null);
    setResumeFailedHint(false);
    setConfirmedNewOnHistoryError(false);
    setHistoryError(null);
    const currentTarget = targetProviderRef.current;
    void loadAvailableProviders(true, currentTarget);
    if (currentTarget) {
      loadSessionHistoryForTarget(currentTarget, { forceFresh: true });
    }
  };

  const handleSelectTargetProvider = (providerId: SupportedAgentProvider) => {
    if (providerId === targetProvider) {
      setErrorMessage(null);
      setResumeFailedHint(false);
      return;
    }
    targetProviderRef.current = providerId;
    setTargetProvider(providerId);
    setTargetModel('');
    setTargetReasoningEffort('');
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setSelectedHistoryChoice({ kind: 'auto' });
    setConfirmedNewOnHistoryError(false);
    setHistoryError(null);
    setBusyConfirm(null);
    setErrorMessage(null);
    setResumeFailedHint(false);
    loadSessionHistoryForTarget(providerId);
    void loadAvailableProviders(false, providerId);
  };

  const handleSelectHistoryOption = (nextValue: string) => {
    const nextChoice: SelectedHistoryChoice = nextValue === ''
      ? { kind: 'new', explicit: true }
      : { kind: 'history', id: nextValue };
    selectedHistoryChoiceRef.current = nextChoice;
    setSelectedHistoryChoice(nextChoice);
    setBusyConfirm(null);
    setErrorMessage(null);
    setResumeFailedHint(false);
    setConfirmedNewOnHistoryError(false);
    if (activeHistoryError) {
      setHistoryError(null);
    }
  };

  const handleSelectTargetModel = (nextModel: string) => {
    setTargetModel(nextModel);
    setBusyConfirm(null);
    if (!nextModel) {
      setTargetReasoningEffort('');
      return;
    }
    const nextOption = targetModels.find((entry) => entry.id === nextModel);
    const nextEfforts = nextOption?.supportedReasoningEfforts ?? [];
    if (!nextEfforts.includes(targetReasoningEffort)) {
      setTargetReasoningEffort('');
    }
  };

  const handleSelectTargetReasoningEffort = (nextEffort: string) => {
    setTargetReasoningEffort(nextEffort);
    setBusyConfirm(null);
  };

  const executeSwitch = async (forceInterrupt: boolean) => {
    if (
      !targetProvider
      || submitting
      || nodeOffline
      || loadingProbes
      || isHistoryPendingForTarget
      || silentRefreshingHistory
      || historyBlocksSubmit
    ) {
      return;
    }

    const boundTarget = forceInterrupt
      ? activeBusyConfirm
      : {
          provider: targetProvider,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          resumeHistoryId: effectiveResumeHistoryId,
        };
    if (!boundTarget) return;

    const seq = ++submitSeqRef.current;
    const submittedAgentId = agent.id;
    const submittedNode = targetNode;

    setSubmitting(true);
    setErrorMessage(null);
    setResumeFailedHint(false);
    if (forceInterrupt) {
      setBusyConfirm(null);
    }

    const payload: SwitchAgentProviderInput = {
      targetProvider: boundTarget.provider,
      ...(boundTarget.model ? { model: boundTarget.model } : {}),
      ...(boundTarget.reasoningEffort ? { reasoningEffort: boundTarget.reasoningEffort } : {}),
      generateHandoff: true,
      wakeForHandoff: true,
      ...(boundTarget.resumeHistoryId ? { resumeHistoryId: boundTarget.resumeHistoryId } : {}),
      ...(forceInterrupt ? { forceInterrupt: true } : {}),
    };

    try {
      const result = agentsCtx
        ? await agentsCtx.switchAgentProvider(submittedAgentId, payload, submittedNode)
        : await submitSwitchAgentProvider(submittedAgentId, payload, submittedNode, selfPeerId);
      invalidateAgentHistoryCache(submittedNode, submittedAgentId);
      if (!agentsCtx && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: {
              agentId: submittedAgentId,
              nodeId: submittedNode,
              provider: result.agent?.provider,
              sessionId: result.agent?.sessionId ?? null,
              previousSessionId: result.switchResult?.archivedSessionId ?? null,
            },
          }),
        );
      }
      if (submitSeqRef.current !== seq) return;
      onSwitched?.(result);
      onClose();
    } catch (err) {
      if (submitSeqRef.current !== seq) return;
      if (!forceInterrupt && isAgentBusyConfirmError(err)) {
        setBusyConfirm({
          message: err.message || '该成员当前正在执行任务，强制切换将立即中断正在运行的 CLI 进程。',
          provider: boundTarget.provider,
          model: boundTarget.model,
          reasoningEffort: boundTarget.reasoningEffort,
          resumeHistoryId: boundTarget.resumeHistoryId,
        });
      } else {
        setBusyConfirm(null);
        setErrorMessage(getSwitchErrorMessage(err));
        const isNonResumeSpecificFailure =
          err instanceof AgentProviderSwitchError
          && (err.code === 'AGENT_HANDOFF_SOURCE_UNREADABLE' || err.code === 'AGENT_SESSION_CHANGED');
        setResumeFailedHint(Boolean(boundTarget.resumeHistoryId) && !isNonResumeSpecificFailure);
      }
    } finally {
      if (submitSeqRef.current === seq) {
        setSubmitting(false);
      }
    }
  };

  if (!open) return null;

  const currentLabel = getProviderDisplayLabel(currentProvider);

  const modalContent = (
    <div
      data-escape-layer
      data-friday-scrim="true"
      data-testid="agent-switch-provider-backdrop"
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`切换引擎：${agent.name}`}
        data-testid="agent-switch-provider-modal"
        className="friday-gba-modal friday-gba-step-enter flex max-h-[90vh] w-full max-w-[540px] flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[2px] border-t-primary bg-[var(--surface-sidebar)] text-foreground shadow-2xl"
      >
        {/* Header: ⇄ 切换引擎 | <成员名> · 当前 <Engine> */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="inline-flex shrink-0 items-center gap-2">
              <ArrowLeftRight className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <h2 className="text-[14px] font-semibold leading-none text-foreground">切换引擎</h2>
            </div>
            <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--surface-divider)]" />
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span className="max-w-[140px] truncate">{agent.name}</span>
              <span aria-hidden="true">·</span>
              <span data-testid="switch-provider-current-badge" className="truncate">
                当前 {currentLabel}
              </span>
            </div>
          </div>

          <button
            type="button"
            data-testid="switch-provider-close"
            aria-label="关闭切换引擎弹窗"
            disabled={submitting}
            onClick={onClose}
            className="friday-gba-btn-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center bg-[var(--surface-bubble)] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-45"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {nodeOffline && (
            <div
              role="alert"
              data-testid="switch-provider-node-offline"
              className="friday-gba-card flex items-center gap-2 bg-[var(--gba-warm)] px-3 py-2 text-xs text-[var(--gba-gold-text)]"
            >
              <WifiOff className="h-3.5 w-3.5 shrink-0" />
              <span>所属节点当前离线，暂不可检测或切换底层引擎。</span>
            </div>
          )}

          {/* Target engines: 5 equal tiles */}
          {!nodeOffline && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">目标引擎</span>
                <button
                  type="button"
                  data-testid="switch-provider-refresh-btn"
                  title="重新检测"
                  aria-label="重新检测"
                  disabled={loadingProbes || isHistoryPendingForTarget || submitting || nodeOffline}
                  onClick={handleManualRefresh}
                  className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-45"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${loadingProbes || silentRefreshing || isHistoryPendingForTarget || silentRefreshingHistory ? 'animate-spin' : ''}`}
                  />
                </button>
              </div>

              {probeError && (
                <div
                  data-testid="switch-provider-probe-error"
                  className="friday-gba-card bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {probeError}
                </div>
              )}

              <div
                data-testid="switch-provider-installed-list"
                className="grid grid-cols-5 gap-2"
              >
                {candidateTargets.map(({ provider: providerId, probe, usable }) => {
                  const meta = LLM_PROVIDER_DISPLAY_META[providerId];
                  const selected = usable && targetProvider === providerId;
                  const reasonLabel =
                    loadingProbes && probes.length === 0
                      ? '检测中…'
                      : probe && probe.installed && !probe.supportsManagedAgent
                        ? '暂不支持托管'
                        : '未安装';
                  const tooltip = usable
                    ? (probe?.version ? `${meta.label} (${probe.version})` : meta.label)
                    : probe?.diagnostics
                      ? `${meta.label}：${reasonLabel}（${probe.diagnostics}）`
                      : `${meta.label}：${reasonLabel}`;
                  return (
                    <button
                      key={providerId}
                      type="button"
                      data-testid={`switch-provider-option-${providerId}`}
                      data-provider-installed={usable ? 'true' : 'false'}
                      aria-pressed={selected}
                      title={tooltip}
                      disabled={!usable || submitting || nodeOffline}
                      onClick={() => handleSelectTargetProvider(providerId)}
                      className={`friday-gba-card relative flex h-[84px] min-w-0 flex-col items-center justify-center gap-2 px-1.5 text-center transition-colors ${
                        !usable
                          ? 'cursor-not-allowed bg-[var(--surface-bubble)]/60 text-muted-foreground opacity-55'
                          : selected
                            ? 'bg-primary/[0.08] text-foreground shadow-[inset_0_0_0_1.5px_var(--gba-border-focus)] dark:bg-primary/[0.18]'
                            : 'bg-[var(--surface-card)] text-foreground hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      {selected && (
                        <Check
                          data-testid={`switch-provider-selected-check-${providerId}`}
                          className="absolute right-1.5 top-1.5 h-3.5 w-3.5 text-primary"
                          aria-hidden="true"
                        />
                      )}
                      <LLMProviderLogo
                        provider={providerId}
                        className={`h-6 w-6 shrink-0 ${usable ? '' : 'grayscale opacity-70'}`}
                      />
                      <span
                        className={`w-full truncate text-[11.5px] leading-tight ${
                          selected ? 'font-semibold text-foreground' : usable ? 'font-medium text-foreground' : 'font-normal text-muted-foreground'
                        }`}
                      >
                        {meta.label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {!loadingProbes && !probeError && probes.length > 0 && installedCount === 0 && (
                <div
                  data-testid="switch-provider-empty"
                  className="friday-gba-card bg-[var(--surface-bubble)] px-3 py-2.5 text-center text-xs text-muted-foreground"
                >
                  暂无其他可用 CLI 引擎
                </div>
              )}

              {/* Fixed side-by-side Model & Reasoning Effort selectors */}
              <div
                data-testid="switch-provider-model-section"
                className="grid grid-cols-2 gap-3 pt-1"
              >
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">模型</span>
                  <FridaySelect
                    ariaLabel="选择目标模型"
                    data-testid="switch-provider-model-select"
                    size="sm"
                    disabled={submitting || loadingProbes || !targetProvider}
                    value={loadingProbes ? '' : (selectedTargetModel ? targetModel : '')}
                    options={targetModelOptions}
                    onChange={handleSelectTargetModel}
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">推理强度</span>
                  <FridaySelect
                    ariaLabel="选择目标推理强度"
                    data-testid="switch-provider-reasoning-select"
                    size="sm"
                    disabled={submitting || loadingProbes || !targetProvider}
                    value={
                      loadingProbes
                        ? ''
                        : (targetSupportedEfforts.includes(targetReasoningEffort) ? targetReasoningEffort : '')
                    }
                    options={targetEffortOptions}
                    onChange={handleSelectTargetReasoningEffort}
                    className="w-full"
                  />
                </div>
              </div>

              {/* Historical session dropdown: lists this agent's resumable sessions for the selected engine + explicit 新建会话 */}
              <div
                data-testid="switch-provider-history-section"
                className="space-y-1.5 pt-1"
              >
                <span className="block text-xs font-medium text-foreground">历史会话</span>
                <FridaySelect
                  ariaLabel="选择历史会话"
                  placeholder="请重新选择历史会话"
                  data-testid="switch-provider-history-select"
                  size="sm"
                  menuMaxHeight={260}
                  disabled={
                    submitting
                    || loadingProbes
                    || isHistoryPendingForTarget
                    || !targetProvider
                    || Boolean(activeHistoryError && resumableEntriesForTarget.length === 0)
                  }
                  value={loadingProbes || isHistoryPendingForTarget ? '' : effectiveSelectedHistoryValue}
                  options={targetHistoryOptions}
                  onChange={handleSelectHistoryOption}
                  className="w-full"
                />
              </div>

              {!isHistoryPendingForTarget && activeHistoryError && (
                <div
                  role="alert"
                  data-testid="switch-provider-history-error"
                  className="friday-gba-card space-y-2 bg-[var(--gba-warm)] px-3 py-2.5 text-xs text-[var(--gba-gold-text)]"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <div className="min-w-0 flex-1 text-[11px] leading-relaxed">
                      {activeHistoryError.message}
                      {confirmedNewOnHistoryError
                        ? '已明确选择新建会话，可直接点击「切换」。'
                        : '为避免误开新会话已暂停切换，请重试、重新选择或明确选择新建会话。'}
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      data-testid="switch-provider-history-retry"
                      disabled={submitting || isHistoryPendingForTarget || nodeOffline || !targetProvider}
                      onClick={() => {
                        if (!targetProvider) return;
                        setBusyConfirm(null);
                        setErrorMessage(null);
                        setResumeFailedHint(false);
                        loadSessionHistoryForTarget(targetProvider, { forceFresh: true });
                      }}
                      className="friday-gba-btn-secondary px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                    >
                      重试检测
                    </button>
                    <button
                      type="button"
                      data-testid="switch-provider-history-confirm-new"
                      aria-pressed={confirmedNewOnHistoryError}
                      disabled={submitting || isHistoryPendingForTarget || loadingProbes || nodeOffline}
                      onClick={() => {
                        const next = !confirmedNewOnHistoryError;
                        setConfirmedNewOnHistoryError(next);
                        setBusyConfirm(null);
                        setErrorMessage(null);
                        setResumeFailedHint(false);
                      }}
                      className={`friday-gba-card inline-flex items-center gap-1 px-2.5 py-1 text-[11px] transition-colors disabled:opacity-45 ${
                        confirmedNewOnHistoryError
                          ? 'bg-primary/[0.12] font-semibold text-foreground shadow-[inset_0_0_0_1.5px_var(--gba-border-focus)] dark:bg-primary/[0.22]'
                          : 'bg-[var(--surface-card)] font-medium text-foreground hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      {confirmedNewOnHistoryError && (
                        <Check className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
                      )}
                      <span>明确新建会话</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Busy 409 secondary confirmation warning (strictly bound to original provider/model/effort/resume snapshot) */}
          {activeBusyConfirm && (
            <div
              role="alert"
              data-testid="switch-provider-busy-confirm"
              className="friday-gba-card space-y-2.5 bg-destructive/10 p-3.5 text-xs text-destructive"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1 text-[11px] leading-relaxed">
                  {activeBusyConfirm.message}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="switch-provider-busy-cancel"
                  disabled={submitting}
                  onClick={() => setBusyConfirm(null)}
                  className="friday-gba-btn-secondary px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="switch-provider-force-confirm"
                  disabled={
                    submitting
                    || nodeOffline
                    || loadingProbes
                    || isHistoryPendingForTarget
                    || silentRefreshingHistory
                    || historyBlocksSubmit
                    || !activeBusyConfirm
                  }
                  onClick={() => void executeSwitch(true)}
                  className="bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity [clip-path:var(--gba-cut-sm)] hover:opacity-90 disabled:opacity-45"
                >
                  {submitting ? '强制切换中…' : '强制中断并切换'}
                </button>
              </div>
            </div>
          )}

          {/* Regular error (explicitly preserves selected history on resume failure; never silently switches or creates new) */}
          {errorMessage && (
            <div
              role="alert"
              data-testid="switch-provider-error"
              className="friday-gba-card space-y-1 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <div>{errorMessage}</div>
              {resumeFailedHint && Boolean(effectiveResumeHistoryId) && (
                <div
                  data-testid="switch-provider-resume-failed-hint"
                  className="text-[11px] text-destructive/85"
                >
                  未自动切换其他会话或新建会话，请重新选择历史会话或改选「新建会话」后重试。
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer: clean right-aligned equal-width Cancel & Switch buttons */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <button
            type="button"
            data-testid="switch-provider-cancel"
            disabled={submitting}
            onClick={onClose}
            className="friday-gba-btn-secondary h-8 min-w-[76px] px-4 text-xs font-medium disabled:opacity-45"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="switch-provider-submit"
            disabled={
              submitting
              || nodeOffline
              || loadingProbes
              || isHistoryPendingForTarget
              || silentRefreshingHistory
              || historyBlocksSubmit
              || !targetProvider
              || Boolean(activeBusyConfirm)
            }
            onClick={() => void executeSwitch(false)}
            className="friday-gba-btn-primary h-8 min-w-[76px] px-4 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting ? '切换中…' : '切换'}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
