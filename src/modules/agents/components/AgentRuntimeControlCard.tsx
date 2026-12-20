import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, ChevronDown, History, Lock, Plus, RefreshCw, Search, X } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  resolveHeroCardMegaTheme,
  RUNTIME_BUSY_LOCK_TITLE,
} from '@/modules/agents/components/heroMegaTheme';
import {
  AgentProviderSwitchError,
  isSupportedAgentProvider,
  resolveDefaultEffortForModel,
  resolveDefaultModelForProvider,
  resolveEffectiveAgentRuntime,
  resolveProviderSelectableModels,
  type AgentHeroMegaForm,
  type AgentProviderProbeWithModels,
  type AgentRecord,
  type AgentSessionHistoryEntry,
  type AvailableProviderInfo,
  type SupportedAgentProvider,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
} from '@/modules/agents/types';
import {
  __resetAvailableProvidersCacheForTests,
  filterPanelHistoryEntries,
  filterResumableEntries,
  formatCurrentSessionLabel,
  formatHistoryModelSummary,
  formatHistoryPreviewTitle,
  formatHistoryShortTime,
  getCachedSessionHistory,
  getHistoryCacheKey,
  getSwitchErrorMessage,
  invalidateAgentHistoryCache,
  matchesHistoryEntrySearch,
  parseSessionHistoryForSwitch,
  setCachedSessionHistory,
  shortSessionCode,
  type HistoryErrorState,
  type SelectedHistoryChoice,
} from '@/modules/agents/utils/sessionHistoryHelpers';
import { submitSwitchAgentProvider } from '@/modules/agents/utils/switchProviderApi';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { isLocalNode, isRemoteNode, normalizePeerId, toSupportedProvider } from '@/shared/nodeRouting';
import {
  availableProvidersCacheByNode,
  getNodeProviderProbes,
  parseSharedProviderProbes,
  setNodeProviderProbes,
  useProviderProbesVersion,
} from '@/shared/providerProbesStore';
import {
  FridaySelect,
  getProviderDisplayLabel,
  LLMProviderLogo,
  MANAGED_AGENT_PROVIDER_ORDER,
  type FridaySelectOption,
} from '@/shared/ui';

export { __resetAvailableProvidersCacheForTests };

type PendingSwitchIntent = 'none' | 'engine' | 'history' | 'new';

type PopoverGeometry = {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  placement: 'top' | 'bottom';
};

export type AgentRuntimeControlCardProps = {
  agent: AgentRecord;
  /** Optional node provider probes preloaded by the host drawer; falls back to shared per-node cache & live probe. */
  availableProviders?: readonly AvailableProviderInfo[] | null;
  liveStatus: 'busy' | 'idle' | 'offline';
  isNodeOffline?: boolean;
  /** Active Mega / Primal form descriptor (metadata only; badge lives on AgentHeroCard portrait). */
  megaForm?: AgentHeroMegaForm | null;
  /** True when the agent's official shiny theme is active (metadata only). */
  isShiny?: boolean;
  /** Prefix for data-testid attributes (defaults to `agent-drawer`). */
  testIdPrefix?: 'agent-drawer' | 'team-hero' | 'chat-quick-card' | (string & {});
  /** Same-engine model / reasoning effort updater (`PATCH /api/agents/:id`, preserving sessionId). */
  onUpdateRuntime?: (patch: {
    model?: string | null;
    reasoningEffort?: string | null;
  }) => void | Promise<void>;
  /** True while a same-engine runtime PATCH is in flight. */
  isUpdatingRuntime?: boolean;
  /** External inline error surfaced from host same-engine runtime PATCH (e.g. 409 AGENT_BUSY / draft active). */
  externalError?: string | null;
  /** Optional callback to clear `externalError` when the user starts a new runtime interaction. */
  onClearExternalError?: () => void;
  /** Callback invoked after an engine/session switch succeeds. */
  onSwitched?: (result: SwitchAgentProviderResult) => void;
};

function toManagedProvider(raw?: string | null): SupportedAgentProvider {
  const clean = (raw ?? '').trim().toLowerCase();
  return isSupportedAgentProvider(clean) ? clean : 'agy';
}

/** Fail-closed guard: only backend-verified `canResume === true` records with a non-empty native session ID may be resumed. */
function isHistoryEntryResumable(
  entry: Pick<AgentSessionHistoryEntry, 'canResume' | 'sessionId'>,
): boolean {
  return entry.canResume === true && Boolean(entry.sessionId?.trim());
}

function buildEntryDisplayTitle(
  entry: AgentSessionHistoryEntry,
  duplicateTitleSet: ReadonlySet<string>,
): string {
  const topic = formatHistoryPreviewTitle(entry);
  const shortTag = shortSessionCode(entry.sessionId, entry.id);
  const hasTopic = Boolean(entry.preview && entry.preview.trim());
  if (!hasTopic) {
    return shortTag ? `(${shortTag}) · 未命名会话` : '未命名会话';
  }
  if (duplicateTitleSet.has(topic) && shortTag) {
    return `(${shortTag}) · ${topic}`;
  }
  return topic;
}

/**
 * Clean two-row Runtime Control Card shared by `AgentDetailDrawer` and `ChatAgentQuickCard`.
 * - Row 1 (Engine bar): Engine selector + trailing Refresh button.
 * - Row 2 (Session block):
 *   - Top sub-row: Current / Pending session readout + always-accessible `历史会话 ▾` trigger (or lock copy when busy/offline/archived).
 *   - Bottom sub-row (indented under session label): Session-scoped Model [· Effort] selectors.
 * - Expanding `历史会话 ▾` opens a searchable all-engine history popover showing each session's
 *   remembered `model · reasoningEffort`, current session `使用中 ✓`, resumable entries,
 *   unresumable `已失效 🔒`, and `+ 用 <引擎> 新建会话`.
 * - Selecting any history entry auto-backfills its remembered model/effort (without overwriting
 *   explicit user edits); selecting new session resets to target engine defaults; confirming sends
 *   the selected model and effort (explicitly passing `reasoningEffort: null` when cleared).
 */
export function AgentRuntimeControlCard({
  agent,
  availableProviders,
  liveStatus,
  isNodeOffline: isNodeOfflineProp,
  megaForm = null,
  isShiny = false,
  testIdPrefix = 'agent-drawer',
  onUpdateRuntime,
  isUpdatingRuntime = false,
  externalError = null,
  onClearExternalError,
  onSwitched,
}: AgentRuntimeControlCardProps) {
  const agentsCtx = useAgentsOptional();
  const { nodes, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const targetNode = normalizePeerId(agent.nodeId, selfPeerId);
  const nodeOffline = useMemo(() => {
    if (typeof isNodeOfflineProp === 'boolean') return isNodeOfflineProp;
    if (typeof contextIsNodeOffline === 'function') {
      return contextIsNodeOffline(targetNode);
    }
    const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === targetNode);
    return Boolean(matched && !matched.isLocal && matched.status !== 'online');
  }, [contextIsNodeOffline, isNodeOfflineProp, nodes, selfPeerId, targetNode]);

  const matchedNode = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === targetNode);
  const nodeDisplayLabel =
    agent.nodeName?.trim()
    || matchedNode?.displayName?.trim()
    || matchedNode?.name?.trim()
    || (isRemoteNode(targetNode, selfPeerId) ? targetNode : '本机');

  const isArchived = agent.status === 'archived';
  const isBusy = liveStatus === 'busy' && !nodeOffline;
  const runtimeLockReason = nodeOffline
    ? '节点离线不可切换'
    : isArchived
      ? '已归档成员不可切换'
      : isBusy
        ? RUNTIME_BUSY_LOCK_TITLE
        : null;
  const lockInlineCopy = nodeOffline
    ? '节点离线不可切换'
    : isArchived
      ? '已归档不可切换'
      : isBusy
        ? '本轮结束后可切换'
        : null;

  const currentProvider = toManagedProvider(agent.provider);
  const probesVersion = useProviderProbesVersion();
  const cachedNodeProbes = useMemo(
    () => (nodeOffline ? [] : getNodeProviderProbes(targetNode)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nodeOffline, probesVersion, targetNode],
  );
  const effectiveProbes = useMemo<readonly AgentProviderProbeWithModels[]>(() => {
    if (nodeOffline) return [];
    if (cachedNodeProbes.length > 0) return cachedNodeProbes;
    if (availableProviders && availableProviders.length > 0) return availableProviders;
    return [];
  }, [availableProviders, cachedNodeProbes, nodeOffline]);

  const probesRef = useRef<readonly AgentProviderProbeWithModels[]>(effectiveProbes);
  probesRef.current = effectiveProbes;

  const [loadingProbes, setLoadingProbes] = useState(false);
  const [silentRefreshing, setSilentRefreshing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [internalUpdatingRuntime, setInternalUpdatingRuntime] = useState(false);
  const [internalRuntimeError, setInternalRuntimeError] = useState<string | null>(null);

  // Pending switch preview state (cross-engine, same-engine history, or explicit new session).
  const [pendingIntent, setPendingIntent] = useState<PendingSwitchIntent>('none');
  const pendingIntentRef = useRef<PendingSwitchIntent>('none');
  pendingIntentRef.current = pendingIntent;
  const [draftProvider, setDraftProvider] = useState<SupportedAgentProvider | null>(null);
  const draftProviderRef = useRef<SupportedAgentProvider | null>(null);
  draftProviderRef.current = draftProvider;
  const [draftModel, setDraftModel] = useState<string>('');
  const draftModelRef = useRef<string>('');
  draftModelRef.current = draftModel;
  const [draftEffort, setDraftEffort] = useState<string>('');
  const draftEffortRef = useRef<string>('');
  draftEffortRef.current = draftEffort;
  const userEditedModelRef = useRef(false);
  const userEditedEffortRef = useRef(false);

  // Target-engine history state (used when switching engine directly in Row 1).
  const [sessionHistory, setSessionHistory] = useState<AgentSessionHistoryEntry[]>([]);
  const sessionHistoryRef = useRef<AgentSessionHistoryEntry[]>([]);
  const [loadedHistoryKey, setLoadedHistoryKey] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [silentRefreshingHistory, setSilentRefreshingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<HistoryErrorState | null>(null);
  const [confirmedNewOnHistoryError, setConfirmedNewOnHistoryError] = useState(false);
  const [selectedHistoryChoice, setSelectedHistoryChoice] = useState<SelectedHistoryChoice>({ kind: 'auto' });
  const selectedHistoryChoiceRef = useRef<SelectedHistoryChoice>({ kind: 'auto' });
  const [pickedHistoryEntry, setPickedHistoryEntry] = useState<AgentSessionHistoryEntry | null>(null);

  // All-engine history popover state (opened by clicking `历史会话 ▾`).
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [allHistoryEntries, setAllHistoryEntries] = useState<AgentSessionHistoryEntry[]>([]);
  const [loadingAllHistory, setLoadingAllHistory] = useState(false);
  const [allHistoryError, setAllHistoryError] = useState<string | null>(null);
  const [popoverGeom, setPopoverGeom] = useState<PopoverGeometry | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [resumeFailedHint, setResumeFailedHint] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const probeSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const allHistorySeqRef = useRef(0);
  const submitSeqRef = useRef(0);

  const isSwitchPending = pendingIntent !== 'none' && draftProvider !== null;
  const isCrossEngine = isSwitchPending && draftProvider !== currentProvider;
  const isEngineInitiatedPending = pendingIntent === 'engine' && isCrossEngine;
  const effectiveUpdatingRuntime = isUpdatingRuntime || internalUpdatingRuntime;

  const resetPendingSwitch = useCallback(() => {
    historySeqRef.current += 1;
    pendingIntentRef.current = 'none';
    draftProviderRef.current = null;
    draftModelRef.current = '';
    draftEffortRef.current = '';
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setPendingIntent('none');
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    setPickedHistoryEntry(null);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSelectedHistoryChoice({ kind: 'auto' });
    setSwitchError(null);
    setResumeFailedHint(false);
  }, []);

  // Reset pending state whenever agent identity, host node, provider, or live session changes.
  useEffect(() => {
    historySeqRef.current += 1;
    allHistorySeqRef.current += 1;
    submitSeqRef.current += 1;
    pendingIntentRef.current = 'none';
    draftProviderRef.current = null;
    draftModelRef.current = '';
    draftEffortRef.current = '';
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    sessionHistoryRef.current = [];
    setPendingIntent('none');
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    setPickedHistoryEntry(null);
    setSessionHistory([]);
    setAllHistoryEntries([]);
    setLoadedHistoryKey(null);
    setLoadingHistory(false);
    setSilentRefreshingHistory(false);
    setLoadingAllHistory(false);
    setHistoryError(null);
    setAllHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSelectedHistoryChoice({ kind: 'auto' });
    setHistoryOpen(false);
    setHistorySearch('');
    setSubmitting(false);
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
  }, [agent.id, agent.sessionId, currentProvider, targetNode]);

  // Clear pending state & close popover if node goes offline or agent becomes busy/archived.
  useEffect(() => {
    if (!runtimeLockReason) return;
    setHistoryOpen(false);
    if (pendingIntentRef.current !== 'none') {
      resetPendingSwitch();
    }
  }, [resetPendingSwitch, runtimeLockReason]);

  const probeById = useMemo(() => {
    const map = new Map<SupportedAgentProvider, AgentProviderProbeWithModels>();
    for (const entry of effectiveProbes) {
      map.set(entry.provider, entry);
    }
    return map;
  }, [effectiveProbes]);

  const currentProbe = probeById.get(currentProvider) ?? null;
  const resolvedCurrentRuntime = resolveEffectiveAgentRuntime(agent, currentProbe);
  const activeProvider: SupportedAgentProvider = isSwitchPending && draftProvider ? draftProvider : currentProvider;
  const activeProbe = probeById.get(activeProvider) ?? null;
  const isQuotaApiLocked = activeProbe?.quotaAccountKind === 'api';
  const quotaLockedModel = isQuotaApiLocked
    ? (activeProbe.quotaLockedModel?.trim() || activeProbe.defaultModel?.trim() || null)
    : null;
  const quotaLockNotice = isQuotaApiLocked
    ? quotaLockedModel
      ? `由额度池 API 账号锁定为 ${quotaLockedModel}`
      : '由额度池 API 账号锁定模型'
    : null;
  const isActiveProviderUsable = Boolean(
    activeProbe && activeProbe.installed && activeProbe.supportsManagedAgent,
  );
  const hasProbesLoaded = effectiveProbes.length > 0;

  const resolveDefaultDraftForProvider = useCallback(
    (provider: SupportedAgentProvider, probesList: readonly AgentProviderProbeWithModels[]) => {
      const matchedProbe = probesList.find((entry) => entry.provider === provider) ?? null;
      if (matchedProbe?.quotaAccountKind === 'api') {
        return {
          model: matchedProbe.quotaLockedModel?.trim() || matchedProbe.defaultModel?.trim() || '',
          effort: '',
        };
      }
      const nextModel = resolveDefaultModelForProvider(matchedProbe);
      if (nextModel) {
        return {
          model: nextModel,
          effort: resolveDefaultEffortForModel(matchedProbe, nextModel),
        };
      }
      if (provider === currentProvider) {
        const resolved = resolveEffectiveAgentRuntime(agent, matchedProbe);
        return {
          model: resolved.model ?? '',
          effort: resolved.reasoningEffort ?? '',
        };
      }
      return { model: '', effort: '' };
    },
    [agent, currentProvider],
  );

  const resolveDraftForHistoryEntry = useCallback(
    (
      entry: Pick<AgentSessionHistoryEntry, 'model' | 'reasoningEffort'>,
      provider: SupportedAgentProvider,
      probesList: readonly AgentProviderProbeWithModels[],
    ) => {
      const matchedProbe = probesList.find((candidate) => candidate.provider === provider) ?? null;
      if (matchedProbe?.quotaAccountKind === 'api') {
        return {
          model: matchedProbe.quotaLockedModel?.trim() || matchedProbe.defaultModel?.trim() || '',
          effort: '',
        };
      }
      const selectable = resolveProviderSelectableModels(matchedProbe);
      const savedModel = typeof entry.model === 'string' ? entry.model.trim() : '';
      const savedEffort = typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort.trim() : '';

      if (savedModel) {
        const matchedModelOpt = selectable.find((candidate) => candidate.id === savedModel) ?? null;
        const supported = matchedModelOpt?.supportedReasoningEfforts ?? [];
        if (supported.length > 0) {
          const effort =
            savedEffort && supported.includes(savedEffort)
              ? savedEffort
              : resolveDefaultEffortForModel(matchedProbe, savedModel);
          return { model: savedModel, effort };
        }
        // Preserve remembered effort when model isn't in probe list or probe returned no effort tiers.
        return { model: savedModel, effort: savedEffort };
      }

      // Legacy history row without recorded model: smoothly fall back to target engine defaults.
      const fallback = resolveDefaultDraftForProvider(provider, probesList);
      if (savedEffort) {
        const fallbackOpt = selectable.find((candidate) => candidate.id === fallback.model) ?? null;
        const supported = fallbackOpt?.supportedReasoningEfforts ?? [];
        const effort =
          supported.length > 0
            ? (supported.includes(savedEffort) ? savedEffort : fallback.effort)
            : savedEffort;
        return { model: fallback.model, effort };
      }
      return fallback;
    },
    [resolveDefaultDraftForProvider],
  );

  const applyHistoryDraftBackfill = useCallback(
    (entry: AgentSessionHistoryEntry, forProvider: SupportedAgentProvider) => {
      if (draftProviderRef.current !== forProvider || pendingIntentRef.current === 'none') {
        return;
      }
      if (userEditedModelRef.current) {
        return;
      }
      const matchedProbe = probesRef.current.find((candidate) => candidate.provider === forProvider) ?? null;
      if (matchedProbe?.quotaAccountKind === 'api') {
        return;
      }
      const resolved = resolveDraftForHistoryEntry(entry, forProvider, probesRef.current);
      if (userEditedEffortRef.current) {
        const keptEffort = draftEffortRef.current.trim();
        const selectable = resolveProviderSelectableModels(matchedProbe);
        const resolvedOpt = selectable.find((candidate) => candidate.id === resolved.model) ?? null;
        const supported = resolvedOpt?.supportedReasoningEfforts ?? [];
        if (!keptEffort || !resolvedOpt || supported.includes(keptEffort)) {
          draftModelRef.current = resolved.model;
          setDraftModel(resolved.model);
        }
        return;
      }
      draftModelRef.current = resolved.model;
      draftEffortRef.current = resolved.effort;
      setDraftModel(resolved.model);
      setDraftEffort(resolved.effort);
    },
    [resolveDraftForHistoryEntry],
  );

  const loadAvailableProviders = useCallback(
    async (
      refresh = false,
      preferredTarget?: SupportedAgentProvider | null,
      options?: { silent?: boolean },
    ) => {
      const silent = Boolean(options?.silent);
      if (nodeOffline || typeof api.providers?.available !== 'function') {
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
        const normalized = parseSharedProviderProbes(payload);
        if (normalized.length > 0 || (availableProvidersCacheByNode.get(targetNode)?.probes.length ?? 0) > 0) {
          setNodeProviderProbes(targetNode, normalized);
        }
        probesRef.current = normalized;
        setProbeError(null);

        const activeTarget = preferredTarget ?? draftProviderRef.current;
        if (activeTarget && pendingIntentRef.current !== 'none') {
          const matchedProbe = normalized.find((entry) => entry.provider === activeTarget);
          if (matchedProbe?.quotaAccountKind === 'api') {
            const locked = matchedProbe.quotaLockedModel?.trim() || matchedProbe.defaultModel?.trim() || '';
            draftModelRef.current = locked;
            draftEffortRef.current = '';
            setDraftModel(locked);
            setDraftEffort('');
          } else {
            const selectable = resolveProviderSelectableModels(matchedProbe);
            const prevModel = draftModelRef.current.trim();
            const nextModel = prevModel || resolveDefaultModelForProvider(matchedProbe);
            const nextModelOpt = selectable.find((entry) => entry.id === nextModel);
            const supportedEfforts = nextModelOpt?.supportedReasoningEfforts ?? [];
            const prevEffort = draftEffortRef.current.trim();
            const nextEffort = !nextModel
              ? ''
              : supportedEfforts.length > 0
                ? (prevEffort && supportedEfforts.includes(prevEffort)
                    ? prevEffort
                    : resolveDefaultEffortForModel(matchedProbe, nextModel))
                : prevEffort;
            draftModelRef.current = nextModel;
            draftEffortRef.current = nextEffort;
            setDraftModel(nextModel);
            setDraftEffort(nextEffort);
          }
        }
      } catch (err) {
        if (probeSeqRef.current !== seq) return;
        if (!silent || probesRef.current.length === 0) {
          setProbeError(err instanceof Error ? err.message : '检测节点可用引擎失败');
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
    [nodeOffline, selfPeerId, targetNode],
  );

  const hasParentProvidedProbes = Boolean(availableProviders && availableProviders.length > 0);
  useEffect(() => {
    if (nodeOffline || hasParentProvidedProbes) return;
    const cached = availableProvidersCacheByNode.get(targetNode);
    if (cached && cached.probes.length > 0) {
      void loadAvailableProviders(false, null, { silent: true });
    } else {
      void loadAvailableProviders(false, null, { silent: false });
    }
  }, [hasParentProvidedProbes, loadAvailableProviders, nodeOffline, targetNode]);

  // Scoped single-provider history fetch (used when user switches Engine directly in Row 1).
  const loadSessionHistory = useCallback(
    async (forProvider: SupportedAgentProvider, options?: { silent?: boolean }) => {
      const silent = Boolean(options?.silent);
      if (nodeOffline) {
        setLoadingHistory(false);
        setSilentRefreshingHistory(false);
        return;
      }
      const seq = ++historySeqRef.current;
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
        const payload = await response.json().catch(() => null);
        if (historySeqRef.current !== seq) return;
        const parsed = parseSessionHistoryForSwitch(payload);
        if (parsed === null) {
          failHistoryLoad('历史会话返回格式异常，无法确认是否有可续接记录。');
          return;
        }
        const panelEntries = filterPanelHistoryEntries(parsed, {
          agentId: expectedAgentId,
          targetNode: expectedNode,
          selfPeerId,
          currentProvider: expectedProvider,
          currentSessionId: expectedSessionId,
          providerFilter: forProvider,
        });
        const nextEntries = filterResumableEntries(
          panelEntries,
          forProvider,
          expectedAgentId,
          expectedNode,
          selfPeerId,
        );
        setCachedSessionHistory(cacheKey, {
          entries: panelEntries,
          provider: expectedProvider,
          sessionId: expectedSessionId,
          updatedAt: expectedUpdatedAt,
          cachedAt: Date.now(),
        });
        sessionHistoryRef.current = panelEntries;
        setSessionHistory(panelEntries);
        setLoadedHistoryKey(cacheKey);

        const prevChoice = selectedHistoryChoiceRef.current;
        if (prevChoice.kind === 'history') {
          const matchedEntry = nextEntries.find((entry) => entry.id === prevChoice.id);
          if (matchedEntry) {
            setHistoryError(null);
            setConfirmedNewOnHistoryError(false);
            applyHistoryDraftBackfill(matchedEntry, forProvider);
          } else {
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
          setHistoryError(null);
          setConfirmedNewOnHistoryError(false);
        } else {
          const lockedEntry = nextEntries[0] ?? null;
          const nextChoice: SelectedHistoryChoice = lockedEntry
            ? { kind: 'history', id: lockedEntry.id }
            : { kind: 'new', explicit: false };
          selectedHistoryChoiceRef.current = nextChoice;
          setSelectedHistoryChoice(nextChoice);
          setHistoryError(null);
          setConfirmedNewOnHistoryError(false);
          if (lockedEntry) {
            applyHistoryDraftBackfill(lockedEntry, forProvider);
          }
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
    [agent.id, agent.sessionId, agent.updatedAt, applyHistoryDraftBackfill, currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  const loadSessionHistoryForTarget = useCallback(
    (forProvider: SupportedAgentProvider, options?: { forceFresh?: boolean }) => {
      if (nodeOffline) {
        setLoadingHistory(false);
        setSilentRefreshingHistory(false);
        return;
      }
      const cacheKey = getHistoryCacheKey(targetNode, agent.id, forProvider);
      const cachedHistory = !options?.forceFresh ? getCachedSessionHistory(cacheKey) : undefined;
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
          const lockedEntry = cachedResumable[0] ?? null;
          const lockedChoice: SelectedHistoryChoice = lockedEntry
            ? { kind: 'history', id: lockedEntry.id }
            : { kind: 'new', explicit: false };
          selectedHistoryChoiceRef.current = lockedChoice;
          setSelectedHistoryChoice(lockedChoice);
          if (lockedEntry) {
            applyHistoryDraftBackfill(lockedEntry, forProvider);
          }
        }
        void loadSessionHistory(forProvider, { silent: true });
      } else {
        sessionHistoryRef.current = [];
        setSessionHistory([]);
        setLoadedHistoryKey(null);
        void loadSessionHistory(forProvider, { silent: false });
      }
    },
    [agent.id, agent.sessionId, agent.updatedAt, applyHistoryDraftBackfill, currentProvider, loadSessionHistory, nodeOffline, selfPeerId, targetNode],
  );

  // All-engine history fetch (no `provider` filter) when opening the `历史会话 ▾` panel directly.
  const loadAllSessionHistory = useCallback(
    async (options?: { forceFresh?: boolean; silent?: boolean }) => {
      const silent = Boolean(options?.silent);
      if (nodeOffline) {
        if (!silent) setLoadingAllHistory(false);
        return;
      }
      const seq = ++allHistorySeqRef.current;
      const expectedAgentId = agent.id;
      const expectedNode = targetNode;
      const expectedProvider = currentProvider;
      const expectedSessionId = agent.sessionId ?? null;
      const expectedUpdatedAt = agent.updatedAt ?? '';
      const cacheKey = getHistoryCacheKey(expectedNode, expectedAgentId, '__all__');
      const cached = !options?.forceFresh ? getCachedSessionHistory(cacheKey) : undefined;
      const hasFreshCache = Boolean(
        cached
        && cached.provider === expectedProvider
        && cached.sessionId === expectedSessionId
        && cached.updatedAt === expectedUpdatedAt,
      );

      if (hasFreshCache && cached) {
        setAllHistoryEntries(cached.entries);
        if (!silent) {
          setAllHistoryError(null);
          setLoadingAllHistory(false);
        }
      } else if (!silent) {
        setLoadingAllHistory(true);
        setAllHistoryError(null);
      }

      try {
        const response = await api.agents.sessionHistory(
          expectedAgentId,
          isLocalNode(expectedNode, selfPeerId) ? undefined : expectedNode,
        );
        if (allHistorySeqRef.current !== seq) return;
        if (!response?.ok) {
          if (!silent && !hasFreshCache) {
            setAllHistoryEntries([]);
            setAllHistoryError(`读取历史会话失败（HTTP ${response?.status ?? 'ERR'}）`);
          }
          return;
        }
        const payload = await response.json().catch(() => null);
        if (allHistorySeqRef.current !== seq) return;
        const parsed = parseSessionHistoryForSwitch(payload);
        if (parsed === null) {
          if (!silent && !hasFreshCache) {
            setAllHistoryEntries([]);
            setAllHistoryError('历史会话返回格式异常');
          }
          return;
        }
        const filtered = filterPanelHistoryEntries(parsed, {
          agentId: expectedAgentId,
          targetNode: expectedNode,
          selfPeerId,
          currentProvider: expectedProvider,
          currentSessionId: expectedSessionId,
        });
        setCachedSessionHistory(cacheKey, {
          entries: filtered,
          provider: expectedProvider,
          sessionId: expectedSessionId,
          updatedAt: expectedUpdatedAt,
          cachedAt: Date.now(),
        });
        setAllHistoryEntries(filtered);
        if (!silent) setAllHistoryError(null);
      } catch (err) {
        if (allHistorySeqRef.current !== seq) return;
        if (!silent && !hasFreshCache) {
          setAllHistoryEntries([]);
          setAllHistoryError(err instanceof Error ? err.message : '读取历史会话失败');
        }
      } finally {
        if (!silent && allHistorySeqRef.current === seq) {
          setLoadingAllHistory(false);
        }
      }
    },
    [agent.id, agent.sessionId, agent.updatedAt, currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  // Measure & clamp floating History Popover geometry inside viewport.
  const syncPopoverGeometry = useCallback(() => {
    const anchor = cardRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const viewportW = window.innerWidth || 1280;
    const viewportH = window.innerHeight || 720;
    const width = Math.min(Math.max(rect.width || 380, 320), viewportW - 16);
    const left = Math.max(8, Math.min(rect.left || 8, viewportW - width - 8));
    const spaceBelow = Math.max(0, viewportH - rect.bottom - 14);
    const spaceAbove = Math.max(0, rect.top - 14);
    const openBelow = spaceBelow >= 260 || spaceBelow >= spaceAbove;
    if (openBelow) {
      setPopoverGeom({
        left,
        width,
        top: Math.max(8, rect.bottom + 6),
        maxHeight: Math.max(180, Math.min(360, spaceBelow || 320)),
        placement: 'bottom',
      });
    } else {
      setPopoverGeom({
        left,
        width,
        bottom: Math.max(8, viewportH - rect.top + 6),
        maxHeight: Math.max(180, Math.min(360, spaceAbove || 320)),
        placement: 'top',
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!historyOpen) {
      setPopoverGeom(null);
      return undefined;
    }
    syncPopoverGeometry();
    const handleViewportChange = () => syncPopoverGeometry();
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [historyOpen, syncPopoverGeometry]);

  // Escape & outside-click handling for History Popover (yields before closing parent drawer/modal).
  useEffect(() => {
    if (!historyOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setHistoryOpen(false);
    };
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (cardRef.current?.contains(target)) return;
      setHistoryOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('mousedown', handleMouseDown);
    searchInputRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [historyOpen]);

  // Row 1 Segment 1: Engine options.
  const engineOptions = useMemo<FridaySelectOption[]>(() => {
    return MANAGED_AGENT_PROVIDER_ORDER.map((providerId) => {
      const probe = probeById.get(providerId) ?? null;
      const usable = Boolean(probe && probe.installed && probe.supportsManagedAgent);
      const isCurrent = providerId === currentProvider;
      const disabled = !isCurrent && (hasProbesLoaded ? !usable : loadingProbes);
      const badge =
        !isCurrent && hasProbesLoaded && !usable
          ? probe && !probe.supportsManagedAgent
            ? '暂不支持'
            : '未安装'
          : undefined;
      return {
        value: providerId,
        label: getProviderDisplayLabel(providerId),
        icon: <LLMProviderLogo provider={providerId} className="h-3.5 w-3.5 shrink-0" />,
        disabled,
        ...(badge ? { badge } : {}),
      };
    });
  }, [currentProvider, hasProbesLoaded, loadingProbes, probeById]);

  // Session-scoped Model options for the active (same or pending) engine.
  const activeSelectableModels = useMemo(
    () => (isQuotaApiLocked
      ? (quotaLockedModel ? [{ id: quotaLockedModel, label: quotaLockedModel }] : [])
      : resolveProviderSelectableModels(activeProbe)),
    [activeProbe, isQuotaApiLocked, quotaLockedModel],
  );

  const activeModelValue = isQuotaApiLocked
    ? (quotaLockedModel ?? '')
    : isSwitchPending
      ? draftModel.trim()
      : (resolvedCurrentRuntime.model ?? '');

  const modelOptions = useMemo<FridaySelectOption[]>(() => {
    if (isQuotaApiLocked) {
      return quotaLockedModel ? [{ value: quotaLockedModel, label: quotaLockedModel }] : [];
    }
    const current = activeModelValue.trim();
    if (loadingProbes && activeSelectableModels.length === 0 && !current) {
      return [];
    }
    const list: FridaySelectOption[] = activeSelectableModels.map((entry) => ({
      value: entry.id,
      label: entry.label?.trim() || entry.id,
    }));
    // Keep remembered session models (or live custom models) selectable even if temporarily absent from probe list.
    if (current && !list.some((item) => item.value === current)) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }, [activeModelValue, activeSelectableModels, isQuotaApiLocked, loadingProbes, quotaLockedModel]);

  const activeModelOption = useMemo(() => {
    if (isQuotaApiLocked) return null;
    const clean = activeModelValue.trim();
    if (!clean) return null;
    return activeSelectableModels.find((entry) => entry.id === clean) ?? null;
  }, [activeModelValue, activeSelectableModels, isQuotaApiLocked]);

  // Session-scoped Reasoning Effort options scoped to the selected model.
  const activeSupportedEfforts = useMemo(
    () => (isQuotaApiLocked ? [] : (activeModelOption?.supportedReasoningEfforts ?? [])),
    [activeModelOption, isQuotaApiLocked],
  );

  const activeEffortValue = isQuotaApiLocked
    ? ''
    : isSwitchPending
      ? (activeModelValue && draftEffort.trim()
          ? (activeSupportedEfforts.length === 0 || activeSupportedEfforts.includes(draftEffort.trim())
              ? draftEffort.trim()
              : '')
          : '')
      : (resolvedCurrentRuntime.reasoningEffort ?? '');

  const effortOptions = useMemo<FridaySelectOption[]>(() => {
    if (isQuotaApiLocked) return [];
    const list: FridaySelectOption[] = activeSupportedEfforts.map((tier) => ({
      value: tier,
      label: tier,
    }));
    const current = activeEffortValue.trim();
    if (current && !list.some((item) => item.value === current)) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }, [activeEffortValue, activeSupportedEfforts, isQuotaApiLocked]);

  const showModelControl = loadingProbes || Boolean(activeModelValue) || modelOptions.length > 0;
  const showEffortControl = !isQuotaApiLocked && (effortOptions.length > 0 || Boolean(activeEffortValue));

  // Target-engine history resolution & fail-closed guards (when engine changed directly in Row 1).
  const currentHistoryKey =
    isEngineInitiatedPending && !nodeOffline && draftProvider
      ? getHistoryCacheKey(targetNode, agent.id, draftProvider)
      : null;

  const isHistoryPendingForTarget = Boolean(
    currentHistoryKey && (loadingHistory || loadedHistoryKey !== currentHistoryKey),
  );

  const resumableEntriesForTarget = useMemo<AgentSessionHistoryEntry[]>(() => {
    if (!isEngineInitiatedPending || nodeOffline || !currentHistoryKey || loadedHistoryKey !== currentHistoryKey) {
      return [];
    }
    return filterResumableEntries(sessionHistory, draftProvider, agent.id, targetNode, selfPeerId);
  }, [agent.id, currentHistoryKey, draftProvider, isEngineInitiatedPending, loadedHistoryKey, nodeOffline, selfPeerId, sessionHistory, targetNode]);

  // Display list for target-engine popover: preserves expired / account_scoped items alongside resumable ones.
  const panelEntriesForTarget = useMemo<AgentSessionHistoryEntry[]>(() => {
    if (!isEngineInitiatedPending || nodeOffline || !currentHistoryKey || loadedHistoryKey !== currentHistoryKey) {
      return [];
    }
    return filterPanelHistoryEntries([...sessionHistory, ...allHistoryEntries], {
      agentId: agent.id,
      targetNode,
      selfPeerId,
      currentProvider,
      currentSessionId: agent.sessionId,
      providerFilter: draftProvider,
    });
  }, [
    agent.id,
    agent.sessionId,
    allHistoryEntries,
    currentHistoryKey,
    currentProvider,
    draftProvider,
    isEngineInitiatedPending,
    loadedHistoryKey,
    nodeOffline,
    selfPeerId,
    sessionHistory,
    targetNode,
  ]);

  const activeHistoryError =
    isEngineInitiatedPending && historyError && (!historyError.scopedProvider || historyError.scopedProvider === draftProvider)
      ? historyError
      : null;

  const historyBlocksSubmit = Boolean(activeHistoryError && !confirmedNewOnHistoryError);

  const effectiveSelectedHistoryValue = useMemo(() => {
    if (!isSwitchPending) return '__current__';
    if (pendingIntent === 'new') return '';
    if (pendingIntent === 'history') {
      return pickedHistoryEntry?.id ?? (selectedHistoryChoice.kind === 'history' ? selectedHistoryChoice.id : '');
    }
    // Engine-initiated cross-engine switch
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
    isSwitchPending,
    pendingIntent,
    pickedHistoryEntry,
    resumableEntriesForTarget,
    selectedHistoryChoice,
  ]);

  const effectiveResumeHistoryId =
    isSwitchPending
    && !isHistoryPendingForTarget
    && effectiveSelectedHistoryValue
    && effectiveSelectedHistoryValue !== '__stale__'
    && effectiveSelectedHistoryValue !== '__current__'
      ? effectiveSelectedHistoryValue
      : null;

  const resolvedPendingHistoryEntry = useMemo<AgentSessionHistoryEntry | null>(() => {
    if (!effectiveResumeHistoryId) return null;
    if (pickedHistoryEntry?.id === effectiveResumeHistoryId) return pickedHistoryEntry;
    return (
      resumableEntriesForTarget.find((entry) => entry.id === effectiveResumeHistoryId)
      ?? allHistoryEntries.find((entry) => entry.id === effectiveResumeHistoryId)
      ?? null
    );
  }, [allHistoryEntries, effectiveResumeHistoryId, pickedHistoryEntry, resumableEntriesForTarget]);

  const canUpdateSameEngine = Boolean(
    onUpdateRuntime || (agentsCtx && agent.status !== 'archived'),
  );
  const canSelectEngine = !runtimeLockReason && !submitting && !effectiveUpdatingRuntime;
  const canSelectModel =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !effectiveUpdatingRuntime
    && !loadingProbes
    && modelOptions.length > 0
    && (isSwitchPending || canUpdateSameEngine);
  const canSelectEffort =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !effectiveUpdatingRuntime
    && !loadingProbes
    && effortOptions.length > 0
    && (isSwitchPending || canUpdateSameEngine);
  const canOpenHistory = !runtimeLockReason && !submitting && !effectiveUpdatingRuntime;
  const canConfirmSwitch =
    isSwitchPending
    && !runtimeLockReason
    && !submitting
    && !loadingProbes
    && !isHistoryPendingForTarget
    && !silentRefreshingHistory
    && !historyBlocksSubmit
    && (!hasProbesLoaded || isActiveProviderUsable);

  const applySameEngineUpdate = useCallback(
    async (patch: { model?: string | null; reasoningEffort?: string | null }) => {
      if (onUpdateRuntime) {
        await onUpdateRuntime(patch);
        return;
      }
      if (!agentsCtx || nodeOffline || isArchived) return;
      setInternalUpdatingRuntime(true);
      setInternalRuntimeError(null);
      try {
        await agentsCtx.updateAgent(agent.id, patch, targetNode);
      } catch (err: unknown) {
        const maybeApiErr = err as { status?: number; code?: string; message?: string } | null;
        if (maybeApiErr?.status === 409 || maybeApiErr?.code === 'AGENT_BUSY') {
          setInternalRuntimeError(maybeApiErr.message || RUNTIME_BUSY_LOCK_TITLE);
        } else {
          setInternalRuntimeError(err instanceof Error ? err.message : '更新模型或推理强度失败，请重试');
        }
      } finally {
        setInternalUpdatingRuntime(false);
      }
    },
    [agent.id, agentsCtx, isArchived, nodeOffline, onUpdateRuntime, targetNode],
  );

  const handleSelectEngine = (nextValue: string) => {
    if (!canSelectEngine) return;
    const nextProvider = toManagedProvider(nextValue);
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    setProbeError(null);
    setHistoryOpen(false);
    onClearExternalError?.();

    if (nextProvider === currentProvider) {
      resetPendingSwitch();
      return;
    }

    const nextProbe = probeById.get(nextProvider) ?? null;
    if (hasProbesLoaded && !(nextProbe && nextProbe.installed && nextProbe.supportsManagedAgent)) {
      return;
    }
    const { model: nextModel, effort: nextEffort } = resolveDefaultDraftForProvider(
      nextProvider,
      effectiveProbes,
    );
    pendingIntentRef.current = 'engine';
    draftProviderRef.current = nextProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setPendingIntent('engine');
    setDraftProvider(nextProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setPickedHistoryEntry(null);
    setSelectedHistoryChoice({ kind: 'auto' });
    setConfirmedNewOnHistoryError(false);
    setHistoryError(null);
    loadSessionHistoryForTarget(nextProvider);
    if (!hasProbesLoaded) {
      void loadAvailableProviders(false, nextProvider);
    }
  };

  const handleSelectModel = (nextModel: string) => {
    if (!canSelectModel) return;
    const trimmed = nextModel.trim();
    if (!trimmed) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    const nextModelOpt = activeSelectableModels.find((entry) => entry.id === trimmed);
    const nextSupported = nextModelOpt?.supportedReasoningEfforts ?? [];

    if (isSwitchPending) {
      userEditedModelRef.current = true;
      draftModelRef.current = trimmed;
      setDraftModel(trimmed);
      const currentDraftEffort = draftEffortRef.current.trim();
      const nextEffort =
        nextSupported.length === 0
          ? ''
          : currentDraftEffort && nextSupported.includes(currentDraftEffort)
            ? currentDraftEffort
            : resolveDefaultEffortForModel(activeProbe, trimmed);
      draftEffortRef.current = nextEffort;
      setDraftEffort(nextEffort);
      return;
    }

    if (trimmed === (resolvedCurrentRuntime.model ?? '')) return;
    const currentEffort = resolvedCurrentRuntime.reasoningEffort?.trim() || '';
    const nextEffort: string | null =
      nextSupported.length === 0
        ? null
        : currentEffort && nextSupported.includes(currentEffort)
          ? currentEffort
          : resolveDefaultEffortForModel(currentProbe, trimmed) || null;
    void applySameEngineUpdate({
      model: trimmed,
      reasoningEffort: nextEffort,
    });
  };

  const handleSelectEffort = (nextEffort: string) => {
    if (!canSelectEffort) return;
    const trimmed = nextEffort.trim();
    if (!trimmed) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    if (isSwitchPending) {
      userEditedEffortRef.current = true;
      draftEffortRef.current = trimmed;
      setDraftEffort(trimmed);
      return;
    }

    if (trimmed === (resolvedCurrentRuntime.reasoningEffort ?? '')) return;
    const effectiveModel = agent.model?.trim() || resolvedCurrentRuntime.model?.trim() || null;
    void applySameEngineUpdate({
      ...(effectiveModel ? { model: effectiveModel } : {}),
      reasoningEffort: trimmed,
    });
  };

  const handleToggleHistoryPopover = () => {
    if (!canOpenHistory) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    setHistoryOpen((prev) => {
      const nextOpen = !prev;
      if (nextOpen) {
        setHistorySearch('');
        // In engine-initiated mode, target-engine history is already loaded; also silently hydrate
        // unfiltered history so target-engine expired / account_scoped items omitted by `?provider=`
        // still appear as `已失效 🔒` inside the popover.
        if (!isEngineInitiatedPending) {
          void loadAllSessionHistory();
        } else {
          void loadAllSessionHistory({ silent: true });
        }
      }
      return nextOpen;
    });
  };

  const handlePickHistoryEntry = (entry: AgentSessionHistoryEntry) => {
    if (!isHistoryEntryResumable(entry)) return;
    const entryProvider = toManagedProvider(entry.provider);
    const entryProbe = probeById.get(entryProvider) ?? null;
    if (
      entryProvider !== currentProvider
      && hasProbesLoaded
      && !(entryProbe && entryProbe.installed && entryProbe.supportsManagedAgent)
    ) {
      return;
    }

    const { model: nextModel, effort: nextEffort } = resolveDraftForHistoryEntry(
      entry,
      entryProvider,
      effectiveProbes,
    );
    const nextChoice: SelectedHistoryChoice = { kind: 'history', id: entry.id };
    pendingIntentRef.current = 'history';
    draftProviderRef.current = entryProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    selectedHistoryChoiceRef.current = nextChoice;
    setPendingIntent('history');
    setDraftProvider(entryProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setPickedHistoryEntry(entry);
    setSelectedHistoryChoice(nextChoice);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSwitchError(null);
    setResumeFailedHint(false);
    setHistoryOpen(false);
    if (!hasProbesLoaded && entryProvider !== currentProvider) {
      void loadAvailableProviders(false, entryProvider);
    }
  };

  const handlePickNewSession = () => {
    const targetProvider = activeProvider;
    const wasPreviewingHistory =
      pendingIntent === 'history'
      || (pendingIntent === 'engine' && effectiveResumeHistoryId !== null);
    const shouldKeepExistingNewDraft =
      !wasPreviewingHistory
      && isSwitchPending
      && draftProvider === targetProvider
      && (userEditedModelRef.current || userEditedEffortRef.current);
    const { model: nextModel, effort: nextEffort } = shouldKeepExistingNewDraft
      ? { model: draftModelRef.current, effort: draftEffortRef.current }
      : resolveDefaultDraftForProvider(targetProvider, effectiveProbes);
    if (!shouldKeepExistingNewDraft) {
      userEditedModelRef.current = false;
      userEditedEffortRef.current = false;
    }
    const nextChoice: SelectedHistoryChoice = { kind: 'new', explicit: true };
    pendingIntentRef.current = 'new';
    draftProviderRef.current = targetProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    selectedHistoryChoiceRef.current = nextChoice;
    setPendingIntent('new');
    setDraftProvider(targetProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setPickedHistoryEntry(null);
    setSelectedHistoryChoice(nextChoice);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSwitchError(null);
    setResumeFailedHint(false);
    setHistoryOpen(false);
  };

  const handleCancelSwitch = () => {
    if (submitting) return;
    setHistoryOpen(false);
    resetPendingSwitch();
    onClearExternalError?.();
  };

  const handleManualRefresh = () => {
    if (runtimeLockReason || loadingProbes || submitting) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    setConfirmedNewOnHistoryError(false);
    setHistoryError(null);
    onClearExternalError?.();
    const currentDraft = draftProviderRef.current;
    void loadAvailableProviders(true, currentDraft);
    if (isEngineInitiatedPending && currentDraft && currentDraft !== currentProvider) {
      loadSessionHistoryForTarget(currentDraft, { forceFresh: true });
    } else if (historyOpen) {
      void loadAllSessionHistory({ forceFresh: true });
    }
  };

  const handleConfirmSwitch = async () => {
    if (!canConfirmSwitch || !draftProvider) return;
    const seq = ++submitSeqRef.current;
    const submittedAgentId = agent.id;
    const submittedNode = targetNode;
    const boundModel = activeModelValue.trim();
    const boundEffort = activeEffortValue.trim();
    const boundResumeId = effectiveResumeHistoryId;
    const isSameProviderSwitch = draftProvider === currentProvider;
    const isSameEngineNewSession =
      !boundResumeId
      && isSameProviderSwitch
      && pendingIntent === 'new';

    setSubmitting(true);
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    setHistoryOpen(false);

    // Cross-engine switches request handoff + silent wake; same-engine history switches
    // and same-engine new sessions omit cross-engine handoff so they also work cleanly
    // as an escape hatch when the outgoing transcript is missing/unreadable.
    const payload: SwitchAgentProviderInput = {
      targetProvider: draftProvider,
      ...(boundModel ? { model: boundModel } : {}),
      ...(boundEffort
        ? { reasoningEffort: boundEffort }
        : boundModel
          ? { reasoningEffort: null }
          : {}),
      ...(isSameProviderSwitch ? {} : { generateHandoff: true, wakeForHandoff: true }),
      ...(boundResumeId ? { resumeHistoryId: boundResumeId } : {}),
      ...(isSameEngineNewSession ? { createNewSession: true } : {}),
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
      resetPendingSwitch();
      onSwitched?.(result);
    } catch (err) {
      if (submitSeqRef.current !== seq) return;
      setSwitchError(getSwitchErrorMessage(err));
      const isNonResumeSpecificFailure =
        err instanceof AgentProviderSwitchError
        && (
          err.code === 'AGENT_HANDOFF_SOURCE_UNREADABLE'
          || err.code === 'AGENT_SESSION_CHANGED'
          || err.code === 'SAME_SESSION'
        );
      setResumeFailedHint(Boolean(boundResumeId) && !isNonResumeSpecificFailure);
    } finally {
      if (submitSeqRef.current === seq) {
        setSubmitting(false);
      }
    }
  };

  // History entries displayed inside the open History Popover.
  const panelSourceEntries = isEngineInitiatedPending ? panelEntriesForTarget : allHistoryEntries;
  const panelLoading = isEngineInitiatedPending ? isHistoryPendingForTarget : loadingAllHistory;
  const panelError = isEngineInitiatedPending ? (activeHistoryError?.message ?? null) : allHistoryError;

  const duplicatePanelTitleSet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of panelSourceEntries) {
      if (!entry.preview || !entry.preview.trim()) continue;
      const title = formatHistoryPreviewTitle(entry);
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [title, count] of counts) {
      if (count > 1) dups.add(title);
    }
    return dups;
  }, [panelSourceEntries]);

  const filteredPanelEntries = useMemo(
    () => panelSourceEntries.filter((entry) => matchesHistoryEntrySearch(entry, historySearch)),
    [historySearch, panelSourceEntries],
  );

  const currentQuotaApiLocked = currentProbe?.quotaAccountKind === 'api';
  const currentQuotaLockedModel = currentQuotaApiLocked
    ? (currentProbe?.quotaLockedModel?.trim() || currentProbe?.defaultModel?.trim() || null)
    : null;
  const currentSessionModelSummary = currentQuotaApiLocked
    ? (currentQuotaLockedModel ?? '')
    : formatHistoryModelSummary(resolvedCurrentRuntime.model, resolvedCurrentRuntime.reasoningEffort);

  const currentShortId = shortSessionCode(agent.sessionId);
  const currentSessionMatchesSearch = useMemo(() => {
    if (!agent.sessionId || isEngineInitiatedPending) return false;
    if (!historySearch.trim()) return true;
    return matchesHistoryEntrySearch(
      {
        id: 'current',
        provider: currentProvider,
        sessionId: agent.sessionId,
        preview: '当前会话 使用中',
        model: currentQuotaApiLocked ? currentQuotaLockedModel : resolvedCurrentRuntime.model,
        reasoningEffort: currentQuotaApiLocked ? null : resolvedCurrentRuntime.reasoningEffort,
        unavailableReason: null,
      },
      historySearch,
    );
  }, [
    agent.sessionId,
    currentProvider,
    currentQuotaApiLocked,
    currentQuotaLockedModel,
    historySearch,
    isEngineInitiatedPending,
    resolvedCurrentRuntime.model,
    resolvedCurrentRuntime.reasoningEffort,
  ]);

  const activeShiny = !isCrossEngine && !isArchived && isShiny;
  const effectiveMegaForm = isQuotaApiLocked ? null : megaForm;
  const megaTheme = isCrossEngine
    ? 'normal'
    : resolveHeroCardMegaTheme(effectiveMegaForm, activeShiny, agent.avatarPokemonId);
  const modelSummary = isQuotaApiLocked
    ? (quotaLockedModel ?? '')
    : [resolvedCurrentRuntime.model, resolvedCurrentRuntime.reasoningEffort]
        .filter(Boolean)
        .join(' · ');
  const inlineErrorText = switchError || probeError || internalRuntimeError || externalError || null;

  const sameEngineSessionLabel = formatCurrentSessionLabel(agent.sessionId);
  const pendingTargetShortId = resolvedPendingHistoryEntry
    ? shortSessionCode(resolvedPendingHistoryEntry.sessionId, resolvedPendingHistoryEntry.id)
    : '';
  const pendingSessionRowLabel = isHistoryPendingForTarget
    ? '检测历史会话中…'
    : effectiveResumeHistoryId
      ? `待切换 · ${pendingTargetShortId || effectiveResumeHistoryId}`
      : '待切换 · 新建会话';

  const confirmTargetHeadline = isHistoryPendingForTarget
    ? `正在检查 ${getProviderDisplayLabel(activeProvider)} 历史会话…`
    : resolvedPendingHistoryEntry
      ? buildEntryDisplayTitle(resolvedPendingHistoryEntry, duplicatePanelTitleSet)
      : `用 ${getProviderDisplayLabel(activeProvider)} 新建会话`;

  const confirmCurrentReassurance = `仍在使用 ${getProviderDisplayLabel(currentProvider)}${
    currentShortId ? ` · ${currentShortId}` : ''
  }`;

  const historyPopoverNode = historyOpen && popoverGeom ? (
    <div
      ref={popoverRef}
      role="listbox"
      aria-label={`${agent.name}的历史会话`}
      data-testid={`${testIdPrefix}-runtime-history-menu`}
      data-escape-layer="friday-select"
      data-placement={popoverGeom.placement}
      style={{
        position: 'fixed',
        left: `${popoverGeom.left}px`,
        width: `${popoverGeom.width}px`,
        ...(popoverGeom.top !== undefined ? { top: `${popoverGeom.top}px` } : {}),
        ...(popoverGeom.bottom !== undefined ? { bottom: `${popoverGeom.bottom}px` } : {}),
        maxHeight: `${popoverGeom.maxHeight}px`,
        zIndex: 10060,
      }}
      className="friday-gba-menu friday-gba-step-enter flex flex-col overflow-hidden bg-[var(--surface-card)] text-[12px] shadow-xl"
    >
      {/* Popover Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3 py-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-[12.5px] font-semibold text-foreground">
            {agent.name}的历史会话
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {nodeDisplayLabel}
          </span>
        </div>
        <button
          type="button"
          aria-label="关闭历史会话"
          onClick={() => setHistoryOpen(false)}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Search Input */}
      <div className="shrink-0 border-b border-[var(--surface-hairline)] px-2.5 py-2">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/75"
          />
          <input
            ref={searchInputRef}
            type="text"
            data-testid={`${testIdPrefix}-runtime-history-search`}
            value={historySearch}
            onChange={(event) => setHistorySearch(event.target.value)}
            placeholder="搜索内容、会话 ID、引擎或模型"
            className="friday-gba-input h-8 w-full pl-8 pr-2.5 text-[12px] text-foreground placeholder:text-muted-foreground/65"
          />
        </div>
      </div>

      {/* Scrollable Sessions List */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {currentSessionMatchesSearch && agent.sessionId && (
          <div
            role="option"
            aria-selected={false}
            aria-disabled="true"
            data-testid={`${testIdPrefix}-runtime-history-current`}
            className="flex cursor-default items-center justify-between gap-2 border-b border-[color:color-mix(in_srgb,var(--surface-hairline)_60%,transparent)] bg-[color-mix(in_srgb,var(--surface-bubble)_60%,transparent)] px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
                <LLMProviderLogo provider={currentProvider} className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{getProviderDisplayLabel(currentProvider)}</span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {currentShortId || agent.sessionId}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                <span>当前活跃会话</span>
                {currentSessionModelSummary && (
                  <>
                    <span>·</span>
                    <span
                      data-testid={`${testIdPrefix}-runtime-history-current-model`}
                      title={currentSessionModelSummary}
                      className="max-w-full truncate font-mono text-[10.5px] text-foreground/75"
                    >
                      {currentSessionModelSummary}
                    </span>
                  </>
                )}
              </div>
            </div>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[2px] bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--gba-green)]">
              <span>使用中</span>
              <Check className="h-3 w-3" />
            </span>
          </div>
        )}

        {panelLoading ? (
          <div
            data-testid={`${testIdPrefix}-runtime-history-loading`}
            className="px-3 py-4 text-center text-[11.5px] text-muted-foreground"
          >
            正在加载历史会话…
          </div>
        ) : panelError ? (
          <div className="flex items-center justify-between gap-2 px-3 py-3 text-[11.5px] text-amber-800 dark:text-amber-200">
            <span className="min-w-0 leading-snug">{panelError}</span>
            <button
              type="button"
              onClick={() => {
                if (isEngineInitiatedPending && draftProvider) {
                  loadSessionHistoryForTarget(draftProvider, { forceFresh: true });
                } else {
                  void loadAllSessionHistory({ forceFresh: true });
                }
              }}
              className="shrink-0 underline underline-offset-2 hover:opacity-80"
            >
              重试
            </button>
          </div>
        ) : filteredPanelEntries.length === 0 ? (
          <div
            data-testid={`${testIdPrefix}-runtime-history-empty`}
            className="px-3 py-4 text-center text-[11.5px] text-muted-foreground/80"
          >
            {historySearch.trim() ? '没有匹配的历史会话' : '暂无其他历史会话'}
          </div>
        ) : (
          filteredPanelEntries.map((entry) => {
            const entryProvider = toManagedProvider(entry.provider);
            const entryProbe = probeById.get(entryProvider) ?? null;
            const entryProviderUnavailable =
              entryProvider !== currentProvider
              && hasProbesLoaded
              && !(entryProbe && entryProbe.installed && entryProbe.supportsManagedAgent);
            const isExpired = !isHistoryEntryResumable(entry);
            const isDisabled = isExpired || entryProviderUnavailable;
            const isSelected = effectiveResumeHistoryId === entry.id;
            const displayTitle = buildEntryDisplayTitle(entry, duplicatePanelTitleSet);
            const shortId = shortSessionCode(entry.sessionId, entry.id);
            const entryModelSummary = formatHistoryModelSummary(entry.model, entry.reasoningEffort);
            const timeLabel = formatHistoryShortTime(entry.endedAt);
            const reasonText = isExpired
              ? (entry.unavailableReason?.trim() || '会话记录已不可续接')
              : entryProviderUnavailable
                ? `${getProviderDisplayLabel(entryProvider)} 未安装`
                : null;

            if (isDisabled) {
              return (
                <div
                  key={entry.id}
                  role="option"
                  aria-selected={false}
                  aria-disabled="true"
                  data-testid={`${testIdPrefix}-runtime-history-invalid-${entry.id}`}
                  title={reasonText ?? undefined}
                  className="flex cursor-not-allowed items-start justify-between gap-2 px-3 py-2 opacity-60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium text-muted-foreground">
                      {displayTitle}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground/80">
                      <LLMProviderLogo provider={toSupportedProvider(entry.provider)} className="h-3 w-3 shrink-0" />
                      <span>{getProviderDisplayLabel(entry.provider)}</span>
                      {shortId && <span className="font-mono">{shortId}</span>}
                      {entryModelSummary && (
                        <>
                          <span>·</span>
                          <span
                            data-testid={`${testIdPrefix}-runtime-history-model-${entry.id}`}
                            title={entryModelSummary}
                            className="max-w-full truncate font-mono text-[10.5px]"
                          >
                            {entryModelSummary}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>{timeLabel}</span>
                    </div>
                    {reasonText && (
                      <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground/85">
                        {reasonText}
                      </div>
                    )}
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-[2px] bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    <span>已失效</span>
                    <Lock className="h-2.5 w-2.5" />
                  </span>
                </div>
              );
            }

            return (
              <button
                key={entry.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`${testIdPrefix}-runtime-history-option-${entry.id}`}
                onClick={() => handlePickHistoryEntry(entry)}
                className={`flex w-full items-start justify-between gap-2 px-3 py-2 text-left transition-colors ${
                  isSelected
                    ? 'bg-[color-mix(in_srgb,var(--gba-blue)_12%,transparent)]'
                    : 'hover:bg-[var(--surface-hover)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-foreground">
                    {displayTitle}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                    <LLMProviderLogo provider={toSupportedProvider(entry.provider)} className="h-3 w-3 shrink-0" />
                    <span>{getProviderDisplayLabel(entry.provider)}</span>
                    {shortId && <span className="font-mono">{shortId}</span>}
                    {entryModelSummary && (
                      <>
                        <span>·</span>
                        <span
                          data-testid={`${testIdPrefix}-runtime-history-model-${entry.id}`}
                          title={entryModelSummary}
                          className="max-w-full truncate font-mono text-[10.5px] text-foreground/75"
                        >
                          {entryModelSummary}
                        </span>
                      </>
                    )}
                    <span>·</span>
                    <span>{timeLabel}</span>
                  </div>
                </div>
                {isSelected && (
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                )}
              </button>
            );
          })
        )}
      </div>

      {/* Footer: Create New Session with Active Engine */}
      <div className="shrink-0 border-t border-[var(--surface-hairline)] p-1.5">
        <button
          type="button"
          role="option"
          aria-selected={pendingIntent === 'new' || (isEngineInitiatedPending && effectiveResumeHistoryId === null)}
          data-testid={`${testIdPrefix}-runtime-history-new-session`}
          onClick={handlePickNewSession}
          className="flex w-full items-center gap-1.5 rounded-[2px] px-2.5 py-1.5 text-left text-[12px] font-medium text-primary transition-colors hover:bg-[var(--surface-hover)]"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          <span>用 {getProviderDisplayLabel(activeProvider)} 新建会话</span>
        </button>
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={cardRef}
      role="group"
      aria-label="引擎、模型、推理强度与历史会话控制"
      data-testid={`${testIdPrefix}-runtime-control-card`}
      data-mega-theme={megaTheme}
      data-shiny-active={activeShiny ? 'true' : 'false'}
      data-runtime-locked={runtimeLockReason ? 'true' : 'false'}
      data-quota-api-locked={isQuotaApiLocked ? 'true' : 'false'}
      data-switch-pending={isSwitchPending ? 'true' : 'false'}
      className={`w-full p-[1px] transition-colors [clip-path:var(--gba-cut)] ${
        isSwitchPending
          ? 'bg-primary/75 dark:bg-primary/80'
          : 'bg-[var(--surface-hairline)] dark:bg-[#3c4553]'
      }`}
    >
      <div className="flex w-full flex-col bg-[var(--surface-card)] text-[12px] [clip-path:var(--gba-cut)]">
        {/* Row 1: Engine Bar (Engine Selector + Trailing Refresh Only) */}
        <div
          data-testid={`${testIdPrefix}-runtime-row-primary`}
          className={`flex min-h-[38px] items-center justify-between gap-2 px-2.5 py-1.5 ${
            runtimeLockReason ? 'text-muted-foreground' : ''
          }`}
        >
          <span data-testid={`${testIdPrefix}-provider-badge`} className="sr-only">
            {resolvedCurrentRuntime.provider}
          </span>
          {modelSummary && (
            <span data-testid={`${testIdPrefix}-model-badge`} className="sr-only">
              {modelSummary}
            </span>
          )}

          {/* Engine Select */}
          <div
            className={`shrink-0 rounded-[2px] transition-colors ${
              isCrossEngine
                ? 'bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] ring-1 ring-primary/35'
                : ''
            }`}
          >
            <FridaySelect
              variant="inline"
              size="xs"
              data-testid={`${testIdPrefix}-runtime-engine`}
              ariaLabel="选择底层引擎"
              title={
                runtimeLockReason
                  ?? `当前引擎 ${getProviderDisplayLabel(activeProvider)}（选择其他引擎进入行内切换确认）`
              }
              value={activeProvider}
              options={engineOptions}
              disabled={!canSelectEngine}
              onChange={handleSelectEngine}
              className={`font-semibold ${isCrossEngine ? 'text-primary dark:text-[var(--gba-blue)]' : 'text-foreground'}`}
            />
          </div>

          {/* Trailing Refresh Button */}
          <button
            type="button"
            data-testid={`${testIdPrefix}-runtime-refresh-btn`}
            disabled={Boolean(runtimeLockReason) || loadingProbes || submitting}
            onClick={handleManualRefresh}
            aria-label="刷新引擎与模型探测"
            title={runtimeLockReason ?? '重新探测当前节点的可用引擎与模型'}
            className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <RefreshCw
              aria-hidden="true"
              className={`h-3 w-3 ${loadingProbes || silentRefreshing ? 'animate-spin' : ''}`}
            />
          </button>
        </div>

        {/* Row 2: Session Block (Top: Current / Pending Session + History Trigger; Bottom: Indented Session Model & Effort) */}
        <div
          data-testid={`${testIdPrefix}-runtime-row-history`}
          className="flex min-h-[36px] flex-col justify-center gap-1 border-t border-[var(--surface-hairline)] px-2.5 py-1.5"
        >
          <div className="flex min-h-[24px] items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <History aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
              <span
                data-testid={`${testIdPrefix}-runtime-session-label`}
                className={`truncate text-[11.5px] ${
                  isSwitchPending
                    ? 'font-medium text-primary dark:text-[var(--gba-blue)]'
                    : 'text-muted-foreground'
                }`}
              >
                {isSwitchPending ? pendingSessionRowLabel : sameEngineSessionLabel}
              </span>
            </div>

            <button
              type="button"
              data-testid={`${testIdPrefix}-runtime-history`}
              data-value={effectiveSelectedHistoryValue === '__stale__' ? '' : effectiveSelectedHistoryValue}
              aria-haspopup="listbox"
              aria-expanded={historyOpen}
              disabled={!canOpenHistory}
              title={runtimeLockReason ?? '查看并切换历史会话或新建会话'}
              onClick={handleToggleHistoryPopover}
              className={`inline-flex shrink-0 items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[11.5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
                runtimeLockReason
                  ? 'cursor-not-allowed text-muted-foreground/80'
                  : historyOpen
                    ? 'bg-[var(--surface-hover)] font-medium text-foreground'
                    : 'font-medium text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              {lockInlineCopy ? (
                <>
                  <Lock aria-hidden="true" className="h-3 w-3 shrink-0" />
                  <span data-testid={`${testIdPrefix}-runtime-lock-hint`}>{lockInlineCopy}</span>
                </>
              ) : (
                <>
                  <span>历史会话</span>
                  <ChevronDown
                    aria-hidden="true"
                    className={`h-3 w-3 shrink-0 transition-transform ${historyOpen ? 'rotate-180' : ''}`}
                  />
                </>
              )}
            </button>
          </div>

          {(showModelControl || showEffortControl) && (
            <div
              data-testid={`${testIdPrefix}-runtime-session-model-row`}
              className={`flex flex-wrap items-center gap-1 pl-5 ${
                runtimeLockReason ? 'text-muted-foreground' : ''
              }`}
            >
              {/* Session Model Select */}
              {showModelControl && (
                <div className="min-w-0 max-w-full">
                  <FridaySelect
                    variant="inline"
                    size="xs"
                    data-testid={`${testIdPrefix}-runtime-model`}
                    ariaLabel="选择模型"
                    title={
                      runtimeLockReason
                        ?? quotaLockNotice
                        ?? (loadingProbes
                          ? '正在检测可用模型…'
                          : modelOptions.length === 0
                            ? '当前引擎无可选模型'
                            : isSwitchPending
                              ? `目标模型 ${activeModelValue || '—'}`
                              : `当前模型 ${activeModelValue || '—'}（选择即生效）`)
                    }
                    placeholder={loadingProbes ? '检测中…' : activeModelValue || '—'}
                    value={activeModelValue}
                    options={modelOptions}
                    disabled={!canSelectModel}
                    onChange={handleSelectModel}
                    className="max-w-full font-mono text-[11.5px] text-foreground/90"
                  />
                </div>
              )}

              {/* Session Reasoning Effort Select */}
              {showModelControl && showEffortControl && (
                <span aria-hidden="true" className="shrink-0 text-muted-foreground/55">·</span>
              )}
              {showEffortControl && (
                <div className="shrink-0">
                  <FridaySelect
                    variant="inline"
                    size="xs"
                    data-testid={`${testIdPrefix}-runtime-effort`}
                    ariaLabel="选择推理强度"
                    title={
                      runtimeLockReason
                        ?? quotaLockNotice
                        ?? (loadingProbes
                          ? '正在检测推理强度…'
                          : isSwitchPending
                            ? `目标推理强度 ${activeEffortValue || '—'}`
                            : `当前推理强度 ${activeEffortValue || '—'}（选择即生效）`)
                    }
                    placeholder={activeEffortValue || '—'}
                    value={activeEffortValue}
                    options={effortOptions}
                    disabled={!canSelectEffort}
                    onChange={handleSelectEffort}
                    className={`font-mono text-[11.5px] ${
                      activeShiny && effectiveMegaForm
                        ? 'font-semibold text-amber-700 dark:text-amber-300'
                        : activeEffortValue
                          ? 'font-medium text-foreground/85'
                          : 'text-muted-foreground'
                    }`}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Inline Confirmation Strip (mandatory before executing any engine/session switch) */}
        {isSwitchPending && (
          <div
            data-testid={`${testIdPrefix}-runtime-confirm-strip`}
            className="flex flex-wrap items-center justify-between gap-2 border-t border-primary/25 bg-[color-mix(in_srgb,var(--gba-blue)_8%,var(--surface-card))] px-2.5 py-2"
          >
            <div className="min-w-0 flex-1">
              <div
                data-testid={`${testIdPrefix}-runtime-confirm-target`}
                className="truncate text-[11.5px] font-medium text-foreground"
                title={confirmTargetHeadline}
              >
                {confirmTargetHeadline}
              </div>
              <div
                data-testid={`${testIdPrefix}-runtime-confirm-current`}
                className="mt-0.5 truncate text-[10.5px] text-muted-foreground"
              >
                {confirmCurrentReassurance}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid={`${testIdPrefix}-runtime-switch-cancel`}
                disabled={submitting}
                onClick={handleCancelSwitch}
                className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <X aria-hidden="true" className="h-3 w-3" />
                <span>取消</span>
              </button>
              <button
                type="button"
                data-testid={`${testIdPrefix}-runtime-switch-confirm`}
                disabled={!canConfirmSwitch}
                onClick={() => void handleConfirmSwitch()}
                className="friday-gba-btn-primary inline-flex h-6 items-center gap-1 px-2.5 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Check aria-hidden="true" className="h-3 w-3" />
                <span>{submitting ? '切换中…' : '确认切换'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Conditional Quota API Account Lock Strip */}
        {quotaLockNotice && (
          <div
            data-testid={`${testIdPrefix}-runtime-quota-lock`}
            className="flex items-center gap-1.5 border-t border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            <Lock aria-hidden="true" className="h-3 w-3 shrink-0" />
            <span className="min-w-0 truncate" title={quotaLockNotice}>
              {quotaLockNotice}
            </span>
          </div>
        )}

        {/* Conditional History Load Failure Guard (never silently falls back to creating a new session) */}
        {activeHistoryError && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-runtime-history-error`}
            className="flex flex-col gap-1.5 border-t border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="inline-flex items-start gap-1.5 leading-snug">
                <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{activeHistoryError.message}</span>
              </span>
              <button
                type="button"
                data-testid={`${testIdPrefix}-runtime-history-retry`}
                disabled={submitting || loadingHistory}
                onClick={() => {
                  if (draftProvider) {
                    setConfirmedNewOnHistoryError(false);
                    setHistoryError(null);
                    loadSessionHistoryForTarget(draftProvider, { forceFresh: true });
                  }
                }}
                className="shrink-0 underline underline-offset-2 hover:opacity-80 disabled:opacity-45"
              >
                重试
              </button>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                data-testid={`${testIdPrefix}-runtime-history-confirm-new`}
                checked={confirmedNewOnHistoryError}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setConfirmedNewOnHistoryError(checked);
                  if (checked) {
                    const explicitNew: SelectedHistoryChoice = { kind: 'new', explicit: true };
                    selectedHistoryChoiceRef.current = explicitNew;
                    setSelectedHistoryChoice(explicitNew);
                  }
                }}
                className="h-3.5 w-3.5 accent-primary"
              />
              <span>忽略历史，按新建会话切换</span>
            </label>
          </div>
        )}

        {/* Conditional Switch / Probe Error Strip */}
        {inlineErrorText && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-runtime-error`}
            className="flex flex-col gap-0.5 border-t border-destructive/25 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
          >
            <span className="inline-flex items-start gap-1.5 leading-snug">
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{inlineErrorText}</span>
            </span>
            {resumeFailedHint && (
              <span data-testid={`${testIdPrefix}-runtime-resume-hint`} className="pl-5 text-[10.5px] opacity-85">
                未静默新建会话，请重试或在历史会话中手动选择「新建会话」。
              </span>
            )}
          </div>
        )}
      </div>

      {historyPopoverNode && typeof document !== 'undefined' && document.body
        ? createPortal(historyPopoverNode, document.body)
        : historyPopoverNode}
    </div>
  );
}

export default AgentRuntimeControlCard;
