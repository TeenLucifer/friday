import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, History, Lock, RefreshCw, X } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  HERO_MEGA_THEME_STYLES,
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
  buildResumableHistoryOptions,
  filterResumableEntries,
  formatCurrentSessionLabel,
  getCachedSessionHistory,
  getHistoryCacheKey,
  getSwitchErrorMessage,
  invalidateAgentHistoryCache,
  parseSessionHistoryForSwitch,
  setCachedSessionHistory,
  type HistoryErrorState,
  type SelectedHistoryChoice,
} from '@/modules/agents/utils/sessionHistoryHelpers';
import { submitSwitchAgentProvider } from '@/modules/agents/utils/switchProviderApi';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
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

export type AgentRuntimeControlCardProps = {
  agent: AgentRecord;
  /** Optional node provider probes preloaded by the host drawer; falls back to shared per-node cache & live probe. */
  availableProviders?: readonly AvailableProviderInfo[] | null;
  liveStatus: 'busy' | 'idle' | 'offline';
  isNodeOffline?: boolean;
  /** Active Mega / Primal form descriptor used to synchronize the chamfered glow border and MEGA/PRIMAL pill. */
  megaForm?: AgentHeroMegaForm | null;
  /** True when the agent's official shiny black-gold theme is active (e.g. Shiny / Shiny Mega Rayquaza). */
  isShiny?: boolean;
  /** Prefix for data-testid attributes (defaults to `agent-drawer`). */
  testIdPrefix?: 'agent-drawer' | 'team-hero';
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
  /** Callback invoked after a cross-engine switch succeeds. */
  onSwitched?: (result: SwitchAgentProviderResult) => void;
};

function toManagedProvider(raw?: string | null): SupportedAgentProvider {
  const clean = (raw ?? '').trim().toLowerCase();
  return isSupportedAgentProvider(clean) ? clean : 'agy';
}

/**
 * Two-row GBA Runtime Control Card positioned directly below `AgentHeroCard` (`468px` width).
 * - Row 1 (strict left-to-right): Engine → Model → Reasoning Effort (+ optional MEGA/PRIMAL pill + probe refresh).
 * - Row 2: History Session dropdown (+ inline `[取消]` / `[确认切换]` when switching to a different engine).
 * - Same-engine model/effort changes apply immediately via `PATCH /api/agents/:id` (preserving `sessionId`);
 *   cross-engine changes enter an inline pending state with resumable session selection before confirming.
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

  const isArchived = agent.status === 'archived';
  const isBusy = liveStatus === 'busy' && !nodeOffline;
  const runtimeLockReason = nodeOffline
    ? '节点离线不可切换'
    : isArchived
      ? '已归档成员不可切换'
      : isBusy
        ? RUNTIME_BUSY_LOCK_TITLE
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

  // Cross-engine draft state (`null` = same-engine immediate mode).
  const [draftProvider, setDraftProvider] = useState<SupportedAgentProvider | null>(null);
  const draftProviderRef = useRef<SupportedAgentProvider | null>(null);
  draftProviderRef.current = draftProvider;
  const [draftModel, setDraftModel] = useState<string>('');
  const draftModelRef = useRef<string>('');
  draftModelRef.current = draftModel;
  const [draftEffort, setDraftEffort] = useState<string>('');
  const draftEffortRef = useRef<string>('');
  draftEffortRef.current = draftEffort;

  // Cross-engine session history state.
  const [sessionHistory, setSessionHistory] = useState<AgentSessionHistoryEntry[]>([]);
  const sessionHistoryRef = useRef<AgentSessionHistoryEntry[]>([]);
  const [loadedHistoryKey, setLoadedHistoryKey] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [silentRefreshingHistory, setSilentRefreshingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<HistoryErrorState | null>(null);
  const [confirmedNewOnHistoryError, setConfirmedNewOnHistoryError] = useState(false);
  const [selectedHistoryChoice, setSelectedHistoryChoice] = useState<SelectedHistoryChoice>({ kind: 'auto' });
  const selectedHistoryChoiceRef = useRef<SelectedHistoryChoice>({ kind: 'auto' });

  const [submitting, setSubmitting] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [resumeFailedHint, setResumeFailedHint] = useState(false);

  const probeSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const submitSeqRef = useRef(0);

  const isCrossEngine = draftProvider !== null && draftProvider !== currentProvider;

  // Reset cross-engine draft whenever agent identity, host node, or live provider changes.
  useEffect(() => {
    historySeqRef.current += 1;
    submitSeqRef.current += 1;
    draftProviderRef.current = null;
    draftModelRef.current = '';
    draftEffortRef.current = '';
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    sessionHistoryRef.current = [];
    setSessionHistory([]);
    setLoadedHistoryKey(null);
    setLoadingHistory(false);
    setSilentRefreshingHistory(false);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setSelectedHistoryChoice({ kind: 'auto' });
    setSubmitting(false);
    setSwitchError(null);
    setResumeFailedHint(false);
  }, [agent.id, currentProvider, targetNode]);

  // Clear cross-engine draft if node goes offline or agent becomes busy/archived.
  useEffect(() => {
    if (!runtimeLockReason) return;
    if (draftProviderRef.current !== null) {
      historySeqRef.current += 1;
      draftProviderRef.current = null;
      setDraftProvider(null);
      setDraftModel('');
      setDraftEffort('');
      setHistoryError(null);
      setConfirmedNewOnHistoryError(false);
      setSwitchError(null);
      setResumeFailedHint(false);
    }
  }, [runtimeLockReason]);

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
        if (activeTarget && activeTarget !== currentProvider) {
          const matchedProbe = normalized.find((entry) => entry.provider === activeTarget);
          if (matchedProbe?.quotaAccountKind === 'api') {
            const locked = matchedProbe.quotaLockedModel?.trim() || matchedProbe.defaultModel?.trim() || '';
            draftModelRef.current = locked;
            draftEffortRef.current = '';
            setDraftModel(locked);
            setDraftEffort('');
          } else {
            const selectable = resolveProviderSelectableModels(matchedProbe);
            const prevModel = draftModelRef.current;
            const nextModel =
              prevModel && selectable.some((entry) => entry.id === prevModel)
                ? prevModel
                : resolveDefaultModelForProvider(matchedProbe);
            const nextModelOpt = selectable.find((entry) => entry.id === nextModel);
            const supportedEfforts = nextModelOpt?.supportedReasoningEfforts ?? [];
            const prevEffort = draftEffortRef.current;
            const nextEffort =
              prevEffort && supportedEfforts.includes(prevEffort)
                ? prevEffort
                : resolveDefaultEffortForModel(matchedProbe, nextModel);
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
    [currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  const hasParentProvidedProbes = Boolean(availableProviders && availableProviders.length > 0);
  // Initial probe hydration (reuses warm per-node cache; only hits network when uncached or refreshing).
  useEffect(() => {
    if (nodeOffline || hasParentProvidedProbes) return;
    const cached = availableProvidersCacheByNode.get(targetNode);
    if (cached && cached.probes.length > 0) {
      void loadAvailableProviders(false, null, { silent: true });
    } else {
      void loadAvailableProviders(false, null, { silent: false });
    }
  }, [hasParentProvidedProbes, loadAvailableProviders, nodeOffline, targetNode]);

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
        const nextEntries = filterResumableEntries(
          parsed,
          forProvider,
          expectedAgentId,
          expectedNode,
          selfPeerId,
        );
        setCachedSessionHistory(cacheKey, {
          entries: nextEntries,
          provider: expectedProvider,
          sessionId: expectedSessionId,
          updatedAt: expectedUpdatedAt,
          cachedAt: Date.now(),
        });
        sessionHistoryRef.current = nextEntries;
        setSessionHistory(nextEntries);
        setLoadedHistoryKey(cacheKey);

        const prevChoice = selectedHistoryChoiceRef.current;
        if (prevChoice.kind === 'history') {
          if (nextEntries.some((entry) => entry.id === prevChoice.id)) {
            setHistoryError(null);
            setConfirmedNewOnHistoryError(false);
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

  const probeById = useMemo(() => {
    const map = new Map<SupportedAgentProvider, AgentProviderProbeWithModels>();
    for (const entry of effectiveProbes) {
      map.set(entry.provider, entry);
    }
    return map;
  }, [effectiveProbes]);

  const currentProbe = probeById.get(currentProvider) ?? null;
  const resolvedCurrentRuntime = resolveEffectiveAgentRuntime(agent, currentProbe);
  const activeProvider: SupportedAgentProvider = isCrossEngine ? draftProvider : currentProvider;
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

  // Row 1 Segment 1: Engine options (logo + display label + disabled badge for uninstalled engines).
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

  // Row 1 Segment 2: Model options for the active (same or draft) engine.
  const activeSelectableModels = useMemo(
    () => (isQuotaApiLocked
      ? (quotaLockedModel ? [{ id: quotaLockedModel, label: quotaLockedModel }] : [])
      : resolveProviderSelectableModels(activeProbe)),
    [activeProbe, isQuotaApiLocked, quotaLockedModel],
  );

  const activeModelValue = isQuotaApiLocked
    ? (quotaLockedModel ?? '')
    : isCrossEngine
      ? (draftModel && activeSelectableModels.some((entry) => entry.id === draftModel) ? draftModel : '')
      : (resolvedCurrentRuntime.model ?? '');

  const modelOptions = useMemo<FridaySelectOption[]>(() => {
    if (isQuotaApiLocked) {
      return quotaLockedModel ? [{ value: quotaLockedModel, label: quotaLockedModel }] : [];
    }
    if (loadingProbes && activeSelectableModels.length === 0) {
      return [];
    }
    const list: FridaySelectOption[] = activeSelectableModels.map((entry) => ({
      value: entry.id,
      label: entry.label?.trim() || entry.id,
    }));
    const current = activeModelValue.trim();
    if (!isCrossEngine && current && !list.some((item) => item.value === current)) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }, [activeModelValue, activeSelectableModels, isCrossEngine, isQuotaApiLocked, loadingProbes, quotaLockedModel]);

  const activeModelOption = useMemo(() => {
    if (isQuotaApiLocked) return null;
    const clean = activeModelValue.trim();
    if (!clean) return null;
    return activeSelectableModels.find((entry) => entry.id === clean) ?? null;
  }, [activeModelValue, activeSelectableModels, isQuotaApiLocked]);

  // Row 1 Segment 3: Reasoning Effort options strictly scoped to the selected model.
  const activeSupportedEfforts = useMemo(
    () => (isQuotaApiLocked ? [] : (activeModelOption?.supportedReasoningEfforts ?? [])),
    [activeModelOption, isQuotaApiLocked],
  );

  const activeEffortValue = isQuotaApiLocked
    ? ''
    : isCrossEngine
      ? (activeModelValue && draftEffort && activeSupportedEfforts.includes(draftEffort) ? draftEffort : '')
      : (resolvedCurrentRuntime.reasoningEffort ?? '');

  const effortOptions = useMemo<FridaySelectOption[]>(() => {
    if (activeSupportedEfforts.length === 0) return [];
    const list: FridaySelectOption[] = activeSupportedEfforts.map((tier) => ({
      value: tier,
      label: tier,
    }));
    const current = activeEffortValue.trim();
    if (!isCrossEngine && current && !list.some((item) => item.value === current)) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }, [activeEffortValue, activeSupportedEfforts, isCrossEngine]);

  // Row 2: Cross-engine session history resolution & fail-closed guards.
  const currentHistoryKey =
    isCrossEngine && !nodeOffline && draftProvider
      ? getHistoryCacheKey(targetNode, agent.id, draftProvider)
      : null;

  const isHistoryPendingForTarget = Boolean(
    currentHistoryKey && (loadingHistory || loadedHistoryKey !== currentHistoryKey),
  );

  const resumableEntriesForTarget = useMemo<AgentSessionHistoryEntry[]>(() => {
    if (!isCrossEngine || nodeOffline || !currentHistoryKey || loadedHistoryKey !== currentHistoryKey) {
      return [];
    }
    return filterResumableEntries(sessionHistory, draftProvider, agent.id, targetNode, selfPeerId);
  }, [agent.id, currentHistoryKey, draftProvider, isCrossEngine, loadedHistoryKey, nodeOffline, selfPeerId, sessionHistory, targetNode]);

  const activeHistoryError =
    isCrossEngine && historyError && (!historyError.scopedProvider || historyError.scopedProvider === draftProvider)
      ? historyError
      : null;

  const historyBlocksSubmit = Boolean(activeHistoryError && !confirmedNewOnHistoryError);

  const effectiveSelectedHistoryValue = useMemo(() => {
    if (!isCrossEngine) return '__current__';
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
    isCrossEngine,
    isHistoryPendingForTarget,
    resumableEntriesForTarget,
    selectedHistoryChoice,
  ]);

  const effectiveResumeHistoryId =
    isCrossEngine
    && !isHistoryPendingForTarget
    && effectiveSelectedHistoryValue
    && effectiveSelectedHistoryValue !== '__stale__'
    && effectiveSelectedHistoryValue !== '__current__'
      ? effectiveSelectedHistoryValue
      : null;

  const sameEngineSessionLabel = formatCurrentSessionLabel(agent.sessionId);

  const historyOptions = useMemo<readonly FridaySelectOption[]>(() => {
    if (!isCrossEngine) {
      return [{ value: '__current__', label: sameEngineSessionLabel }];
    }
    if (loadingProbes || isHistoryPendingForTarget) {
      return [{ value: '', label: '检测历史会话中…' }];
    }
    return buildResumableHistoryOptions(resumableEntriesForTarget);
  }, [isCrossEngine, isHistoryPendingForTarget, loadingProbes, resumableEntriesForTarget, sameEngineSessionLabel]);

  const canSelectEngine = !runtimeLockReason && !submitting && !isUpdatingRuntime;
  const canSelectModel =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !isUpdatingRuntime
    && !loadingProbes
    && modelOptions.length > 0
    && (isCrossEngine || Boolean(onUpdateRuntime));
  const canSelectEffort =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !isUpdatingRuntime
    && !loadingProbes
    && effortOptions.length > 0
    && (isCrossEngine || Boolean(onUpdateRuntime));
  const canSelectHistory =
    isCrossEngine
    && !runtimeLockReason
    && !submitting
    && !loadingProbes
    && !isHistoryPendingForTarget
    && !activeHistoryError;
  const canConfirmSwitch =
    isCrossEngine
    && !runtimeLockReason
    && !submitting
    && !loadingProbes
    && !isHistoryPendingForTarget
    && !silentRefreshingHistory
    && !historyBlocksSubmit
    && (!hasProbesLoaded || isActiveProviderUsable);

  const handleSelectEngine = (nextValue: string) => {
    if (!canSelectEngine) return;
    const nextProvider = toManagedProvider(nextValue);
    setSwitchError(null);
    setResumeFailedHint(false);
    setProbeError(null);
    onClearExternalError?.();

    if (nextProvider === currentProvider) {
      // Returning to current engine cancels cross-engine draft cleanly.
      historySeqRef.current += 1;
      draftProviderRef.current = null;
      draftModelRef.current = '';
      draftEffortRef.current = '';
      setDraftProvider(null);
      setDraftModel('');
      setDraftEffort('');
      setHistoryError(null);
      setConfirmedNewOnHistoryError(false);
      selectedHistoryChoiceRef.current = { kind: 'auto' };
      setSelectedHistoryChoice({ kind: 'auto' });
      return;
    }

    const nextProbe = probeById.get(nextProvider) ?? null;
    if (hasProbesLoaded && !(nextProbe && nextProbe.installed && nextProbe.supportsManagedAgent)) {
      return;
    }
    const nextModel = nextProbe?.quotaAccountKind === 'api'
      ? (nextProbe.quotaLockedModel?.trim() || nextProbe.defaultModel?.trim() || '')
      : resolveDefaultModelForProvider(nextProbe);
    const nextEffort = nextProbe?.quotaAccountKind === 'api'
      ? ''
      : resolveDefaultEffortForModel(nextProbe, nextModel);
    draftProviderRef.current = nextProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    setDraftProvider(nextProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    selectedHistoryChoiceRef.current = { kind: 'auto' };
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
    setResumeFailedHint(false);
    onClearExternalError?.();

    const nextModelOpt = activeSelectableModels.find((entry) => entry.id === trimmed);
    const nextSupported = nextModelOpt?.supportedReasoningEfforts ?? [];

    if (isCrossEngine) {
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

    if (!onUpdateRuntime || trimmed === (resolvedCurrentRuntime.model ?? '')) return;
    const currentEffort = resolvedCurrentRuntime.reasoningEffort?.trim() || '';
    const nextEffort: string | null =
      nextSupported.length === 0
        ? null
        : currentEffort && nextSupported.includes(currentEffort)
          ? currentEffort
          : resolveDefaultEffortForModel(currentProbe, trimmed) || null;
    void onUpdateRuntime({
      model: trimmed,
      reasoningEffort: nextEffort,
    });
  };

  const handleSelectEffort = (nextEffort: string) => {
    if (!canSelectEffort) return;
    const trimmed = nextEffort.trim();
    if (!trimmed) return;
    setSwitchError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    if (isCrossEngine) {
      draftEffortRef.current = trimmed;
      setDraftEffort(trimmed);
      return;
    }

    if (!onUpdateRuntime || trimmed === (resolvedCurrentRuntime.reasoningEffort ?? '')) return;
    const effectiveModel = agent.model?.trim() || resolvedCurrentRuntime.model?.trim() || null;
    void onUpdateRuntime({
      ...(effectiveModel ? { model: effectiveModel } : {}),
      reasoningEffort: trimmed,
    });
  };

  const handleSelectHistory = (nextValue: string) => {
    if (!isCrossEngine) return;
    const nextChoice: SelectedHistoryChoice = nextValue === ''
      ? { kind: 'new', explicit: true }
      : { kind: 'history', id: nextValue };
    selectedHistoryChoiceRef.current = nextChoice;
    setSelectedHistoryChoice(nextChoice);
    setSwitchError(null);
    setResumeFailedHint(false);
    setConfirmedNewOnHistoryError(false);
    if (activeHistoryError) {
      setHistoryError(null);
    }
  };

  const handleCancelSwitch = () => {
    if (submitting) return;
    historySeqRef.current += 1;
    draftProviderRef.current = null;
    draftModelRef.current = '';
    draftEffortRef.current = '';
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setSelectedHistoryChoice({ kind: 'auto' });
    setSwitchError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();
  };

  const handleManualRefresh = () => {
    if (runtimeLockReason || loadingProbes || submitting) return;
    setSwitchError(null);
    setResumeFailedHint(false);
    setConfirmedNewOnHistoryError(false);
    setHistoryError(null);
    onClearExternalError?.();
    const currentDraft = draftProviderRef.current;
    void loadAvailableProviders(true, currentDraft);
    if (currentDraft && currentDraft !== currentProvider) {
      loadSessionHistoryForTarget(currentDraft, { forceFresh: true });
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

    setSubmitting(true);
    setSwitchError(null);
    setResumeFailedHint(false);

    const payload: SwitchAgentProviderInput = {
      targetProvider: draftProvider,
      ...(boundModel ? { model: boundModel } : {}),
      ...(boundEffort ? { reasoningEffort: boundEffort } : {}),
      generateHandoff: true,
      wakeForHandoff: true,
      ...(boundResumeId ? { resumeHistoryId: boundResumeId } : {}),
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
      draftProviderRef.current = null;
      draftModelRef.current = '';
      draftEffortRef.current = '';
      setDraftProvider(null);
      setDraftModel('');
      setDraftEffort('');
      setHistoryError(null);
      setConfirmedNewOnHistoryError(false);
      onSwitched?.(result);
    } catch (err) {
      if (submitSeqRef.current !== seq) return;
      setSwitchError(getSwitchErrorMessage(err));
      const isNonResumeSpecificFailure =
        err instanceof AgentProviderSwitchError
        && (err.code === 'AGENT_HANDOFF_SOURCE_UNREADABLE' || err.code === 'AGENT_SESSION_CHANGED');
      setResumeFailedHint(Boolean(boundResumeId) && !isNonResumeSpecificFailure);
    } finally {
      if (submitSeqRef.current === seq) {
        setSubmitting(false);
      }
    }
  };

  const activeShiny = !isCrossEngine && !isArchived && isShiny;
  const effectiveMegaForm = isQuotaApiLocked ? null : megaForm;
  const megaTheme = isCrossEngine
    ? 'normal'
    : resolveHeroCardMegaTheme(effectiveMegaForm, activeShiny, agent.avatarPokemonId);
  const themeStyles = HERO_MEGA_THEME_STYLES[megaTheme];
  const activeMegaBadge = !isCrossEngine && effectiveMegaForm ? effectiveMegaForm : null;
  const modelSummary = isQuotaApiLocked
    ? (quotaLockedModel ?? '')
    : [resolvedCurrentRuntime.model, resolvedCurrentRuntime.reasoningEffort]
        .filter(Boolean)
        .join(' · ');
  const lockHintShort = nodeOffline ? '节点离线' : isArchived ? '已归档' : isBusy ? '执行中' : null;
  const inlineErrorText = switchError || probeError || externalError || null;

  return (
    <div
      role="group"
      aria-label="引擎、模型、推理强度与历史会话控制"
      data-testid={`${testIdPrefix}-runtime-control-card`}
      data-mega-theme={megaTheme}
      data-shiny-active={activeShiny ? 'true' : 'false'}
      data-runtime-locked={runtimeLockReason ? 'true' : 'false'}
      data-quota-api-locked={isQuotaApiLocked ? 'true' : 'false'}
      data-switch-pending={isCrossEngine ? 'true' : 'false'}
      className={`w-full p-[1.5px] transition-colors [clip-path:var(--gba-cut)] ${
        isCrossEngine
          ? 'bg-primary/80 dark:bg-primary/85'
          : themeStyles.barShell
      }`}
    >
      <div
        className={`flex w-full flex-col bg-[var(--surface-card)] text-[12px] [clip-path:var(--gba-cut)] ${
          runtimeLockReason ? 'opacity-75' : ''
        }`}
      >
        {/* Row 1: Engine → Model → Reasoning Effort (+ optional MEGA badge + Refresh) */}
        <div
          data-testid={`${testIdPrefix}-runtime-row-primary`}
          className="flex min-h-[38px] items-center gap-1 px-2.5 py-1.5"
        >
          {/* Preserve raw provider id readout for accessibility & diagnostics */}
          <span data-testid={`${testIdPrefix}-provider-badge`} className="sr-only">
            {resolvedCurrentRuntime.provider}
          </span>
          {modelSummary && (
            <span data-testid={`${testIdPrefix}-model-badge`} className="sr-only">
              {modelSummary}
            </span>
          )}

          {/* 1. Engine Select */}
          <div className="shrink-0">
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
              className="font-semibold text-foreground"
            />
          </div>

          <span aria-hidden="true" className="shrink-0 text-muted-foreground/55">·</span>

          {/* 2. Model Select (strictly BEFORE Reasoning Effort) */}
          <div className="min-w-0 flex-1">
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
                      : isCrossEngine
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

          <span aria-hidden="true" className="shrink-0 text-muted-foreground/55">·</span>

          {/* 3. Reasoning Effort Select (strictly AFTER Model, always visible even when disabled `—`) */}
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
                    : effortOptions.length === 0
                      ? '当前模型不支持独立推理档位'
                      : isCrossEngine
                        ? `目标推理强度 ${activeEffortValue || '—'}`
                        : `当前推理强度 ${activeEffortValue || '—'}（选择即生效）`)
              }
              placeholder={activeEffortValue || '—'}
              value={activeEffortValue}
              options={effortOptions}
              disabled={!canSelectEffort}
              onChange={handleSelectEffort}
              className={`font-mono text-[11.5px] ${
                activeMegaBadge && activeShiny
                  ? 'font-semibold text-amber-700 dark:text-amber-300'
                  : activeMegaBadge
                    ? 'font-semibold text-fuchsia-600 dark:text-fuchsia-400'
                    : activeEffortValue
                      ? 'font-medium text-foreground/85'
                      : 'text-muted-foreground'
              }`}
            />
          </div>

          {activeMegaBadge ? (
            <span
              data-testid={`${testIdPrefix}-mega-badge`}
              data-mega-kind={activeMegaBadge.kind}
              data-mega-variant={activeMegaBadge.variant}
              className={`font-pixel ml-0.5 inline-flex shrink-0 items-center px-1.5 py-0.5 text-[9px] font-bold leading-none tracking-wider shadow-sm [clip-path:var(--gba-cut-sm)] ${
                activeShiny
                  ? 'bg-gradient-to-r from-amber-400 via-yellow-300 to-rose-500 text-zinc-950'
                  : 'bg-gradient-to-r from-cyan-500 via-fuchsia-500 to-amber-400 text-white'
              }`}
            >
              {activeMegaBadge.kind === 'primal'
                ? activeShiny
                  ? 'PRIMAL ★'
                  : 'PRIMAL'
                : activeShiny
                  ? 'MEGA ★'
                  : 'MEGA'}
            </span>
          ) : activeShiny ? (
            <span
              data-testid={`${testIdPrefix}-shiny-badge`}
              className="font-pixel ml-0.5 inline-flex shrink-0 items-center bg-gradient-to-r from-zinc-900 via-zinc-800 to-amber-600 px-1.5 py-0.5 text-[9px] font-bold leading-none tracking-wider text-amber-200 ring-1 ring-amber-400/50 shadow-sm [clip-path:var(--gba-cut-sm)]"
            >
              闪光 ★
            </span>
          ) : null}

          <button
            type="button"
            data-testid={`${testIdPrefix}-runtime-refresh-btn`}
            disabled={Boolean(runtimeLockReason) || loadingProbes || submitting}
            onClick={handleManualRefresh}
            aria-label="刷新引擎与模型探测"
            title={runtimeLockReason ?? '重新探测当前节点的可用引擎与模型'}
            className="ml-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <RefreshCw
              aria-hidden="true"
              className={`h-3 w-3 ${loadingProbes || silentRefreshing ? 'animate-spin' : ''}`}
            />
          </button>
        </div>

        {/* Row 2: History Session Dropdown (+ Cross-Engine Inline Confirm Buttons) */}
        <div
          data-testid={`${testIdPrefix}-runtime-row-history`}
          className="flex min-h-[36px] items-center justify-between gap-2 border-t border-[var(--surface-hairline)] px-2.5 py-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <History aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />
            <div className="min-w-0 flex-1">
              <FridaySelect
                variant="inline"
                size="xs"
                data-testid={`${testIdPrefix}-runtime-history`}
                ariaLabel="选择历史会话"
                title={
                  runtimeLockReason
                    ?? (!isCrossEngine
                      ? '切换引擎后可选历史会话或新建会话'
                      : isHistoryPendingForTarget
                        ? '正在加载目标引擎可续接历史会话…'
                        : activeHistoryError
                          ? activeHistoryError.message
                          : '选择目标引擎的历史会话或新建会话')
                }
                placeholder={
                  !isCrossEngine
                    ? sameEngineSessionLabel
                    : loadingProbes || isHistoryPendingForTarget
                      ? '检测历史会话中…'
                      : '新建会话'
                }
                value={effectiveSelectedHistoryValue === '__stale__' ? '' : effectiveSelectedHistoryValue}
                options={historyOptions}
                disabled={!canSelectHistory}
                onChange={handleSelectHistory}
                className={`max-w-full text-[11.5px] ${
                  isCrossEngine ? 'text-foreground/90' : 'text-muted-foreground'
                }`}
              />
            </div>
          </div>

          {isCrossEngine ? (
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
          ) : lockHintShort ? (
            <span
              data-testid={`${testIdPrefix}-runtime-lock-hint`}
              title={runtimeLockReason ?? undefined}
              className="shrink-0 text-[11px] text-muted-foreground"
            >
              {lockHintShort}
            </span>
          ) : null}
        </div>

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
                未静默新建会话，请重试或在上方手动选择「新建会话」。
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default AgentRuntimeControlCard;
