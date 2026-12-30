import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  History,
  Lock,
  MessageSquareText,
  Plus,
  RefreshCw,
  Search,
  SquarePen,
  X,
  Zap,
} from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  resolveHeroCardMegaTheme,
  RUNTIME_BUSY_LOCK_TITLE,
} from '@/modules/agents/components/heroMegaTheme';
import {
  AgentProviderSwitchError,
  formatServiceTierLabel,
  isAcceleratedServiceTier,
  isSupportedAgentProvider,
  normalizeServiceTier,
  resolveDefaultEffortForModel,
  resolveDefaultModelForProvider,
  resolveDefaultServiceTierForModel,
  resolveEffectiveAgentRuntime,
  resolveProviderSelectableModels,
  type AgentHeroMegaForm,
  type AgentProviderProbeWithModels,
  type AgentRecord,
  type AgentSessionHistoryEntry,
  type AvailableProviderInfo,
  type ProviderServiceTierOption,
  type SupportedAgentProvider,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
} from '@/modules/agents/types';
import {
  __resetAvailableProvidersCacheForTests,
  filterPanelHistoryEntries,
  filterResumableEntries,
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
  fetchAndCacheNodeProviderProbes,
  getNodeProviderProbes,
  hasInstalledProviderWithEmptyModels,
  isNodeProviderProbesExpired,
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

type PendingSwitchIntent = 'none' | 'params' | 'engine' | 'history' | 'new';

type DraftSnapshot = {
  provider: SupportedAgentProvider;
  model: string;
  effort: string;
  serviceTier: string;
};

type DiffItem = {
  key: string;
  label: string;
  from: string;
  to: string;
  toAccent: 'blue' | 'gold';
};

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
  /** Same-engine model / reasoning effort / speed tier updater (`PATCH /api/agents/:id`, preserving sessionId). */
  onUpdateRuntime?: (patch: {
    model?: string | null;
    reasoningEffort?: string | null;
    serviceTier?: string | null;
  }) => boolean | void | Promise<boolean | void>;
  /** True while a same-engine runtime PATCH is in flight. */
  isUpdatingRuntime?: boolean;
  /** External inline error surfaced from host same-engine runtime PATCH (e.g. 409 AGENT_BUSY / draft active). */
  externalError?: string | null;
  /** Optional callback to clear `externalError` when the user starts a new runtime interaction. */
  onClearExternalError?: () => void;
  /** Callback invoked after an engine/session switch succeeds. */
  onSwitched?: (result: SwitchAgentProviderResult) => void;
};

const DIRTY_SELECT_CLASS =
  '[box-shadow:inset_0_0_0_1.5px_var(--gba-blue)] bg-[color-mix(in_srgb,var(--gba-blue)_10%,var(--surface-bubble))] dark:bg-[color-mix(in_srgb,var(--gba-blue)_14%,var(--surface-bubble))]';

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

function formatServiceTierBadge(description?: string | null): string | undefined {
  const clean = typeof description === 'string' ? description.trim() : '';
  if (!clean) return undefined;
  const firstClause = clean.split(/[,，]/)[0]?.trim() || clean;
  return firstClause.length <= 24 ? firstClause : `${firstClause.slice(0, 23)}…`;
}

function getModelDisplayLabel(
  probe: AvailableProviderInfo | null | undefined,
  modelId: string,
): string {
  const clean = modelId.trim();
  if (!clean) return '—';
  const matched = resolveProviderSelectableModels(probe).find((entry) => entry.id === clean);
  return matched?.label?.trim() || clean;
}

function formatSpeedDiffValue(
  tier: string,
  supportedTiers?: readonly ProviderServiceTierOption[] | null,
): string {
  const clean = normalizeServiceTier(tier);
  if (!clean) return '无';
  const label = formatServiceTierLabel(clean, supportedTiers);
  return isAcceleratedServiceTier(clean) ? `⚡ ${label}` : label;
}

function resolveValidServiceTierSet(
  tiers: readonly ProviderServiceTierOption[] | undefined,
): ReadonlySet<string> {
  if (!tiers || tiers.length === 0) return new Set<string>();
  const set = new Set<string>(['default']);
  for (const tier of tiers) {
    const id = normalizeServiceTier(tier.id);
    if (id) set.add(id);
  }
  return set;
}

/**
 * Unified Runtime Control Card (`v3.5.22`) shared by `AgentDetailDrawer` and `ChatAgentQuickCard`.
 * - Top header bar: Current/Pending/New session readout + `历史会话` + `+ 新建会话` + `↻` refresh
 *   (or `新建会话` + `仍在使用 <shortId>` in new-session draft mode).
 * - Middle labeled 2×2 parameter grid (`引擎` / `模型` / `推理强度` / `速度`):
 *   - `速度` renders ONLY when the selected model advertises `supportedServiceTiers` (never forged for AGY/Claude/API accounts).
 *   - Modified fields highlight with a blue inset border; accelerated speed (`Fast`) renders with warm-gold ⚡ icon & label.
 * - Unified bottom diff preview & confirmation bar:
 *   - ALL parameter edits, engine changes, history picks, and new-session selections stay strictly in local draft with 0 eager requests.
 *   - Clicking `取消` reverts all local edits; clicking `应用更改` or `新建并切换` executes the single atomic PATCH or switch-provider call.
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

  // Unified draft state for all edits: same-engine params, cross-engine switch, history resume, or new session.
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
  const [draftServiceTier, setDraftServiceTier] = useState<string>('');
  const draftServiceTierRef = useRef<string>('');
  draftServiceTierRef.current = draftServiceTier;
  const newSessionBaselineRef = useRef<DraftSnapshot | null>(null);
  const userEditedModelRef = useRef(false);
  const userEditedEffortRef = useRef(false);
  const userEditedServiceTierRef = useRef(false);

  // Target-engine history state (used when switching engine directly in the `引擎` selector).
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

  // All-engine history popover state (opened by clicking `历史会话`).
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
  const isParamsOnlyPending = pendingIntent === 'params' && draftProvider === currentProvider;
  const isSessionOrEnginePending = isSwitchPending && !isParamsOnlyPending;
  const isCrossEngine = isSwitchPending && draftProvider !== currentProvider;
  const isEngineInitiatedPending = pendingIntent === 'engine' && isCrossEngine;
  const effectiveUpdatingRuntime = isUpdatingRuntime || internalUpdatingRuntime;

  const resetPendingSwitch = useCallback(() => {
    historySeqRef.current += 1;
    pendingIntentRef.current = 'none';
    draftProviderRef.current = null;
    draftModelRef.current = '';
    draftEffortRef.current = '';
    draftServiceTierRef.current = '';
    newSessionBaselineRef.current = null;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    userEditedServiceTierRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setPendingIntent('none');
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    setDraftServiceTier('');
    setPickedHistoryEntry(null);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSelectedHistoryChoice({ kind: 'auto' });
    setSwitchError(null);
    setInternalRuntimeError(null);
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
    draftServiceTierRef.current = '';
    newSessionBaselineRef.current = null;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    userEditedServiceTierRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    sessionHistoryRef.current = [];
    setPendingIntent('none');
    setDraftProvider(null);
    setDraftModel('');
    setDraftEffort('');
    setDraftServiceTier('');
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
  const currentQuotaApiLocked = currentProbe?.quotaAccountKind === 'api';
  const currentQuotaLockedModel = currentQuotaApiLocked
    ? (currentProbe?.quotaLockedModel?.trim() || currentProbe?.defaultModel?.trim() || null)
    : null;

  const liveModel = currentQuotaApiLocked
    ? (currentQuotaLockedModel ?? '')
    : (resolvedCurrentRuntime.model ?? '');
  const liveEffort = currentQuotaApiLocked
    ? ''
    : (resolvedCurrentRuntime.reasoningEffort ?? '');
  const currentModelOption = useMemo(() => {
    if (currentQuotaApiLocked || !liveModel) return null;
    return resolveProviderSelectableModels(currentProbe).find((entry) => entry.id === liveModel) ?? null;
  }, [currentProbe, currentQuotaApiLocked, liveModel]);
  const currentSupportedServiceTiers = useMemo<readonly ProviderServiceTierOption[]>(
    () => (currentQuotaApiLocked ? [] : (currentModelOption?.supportedServiceTiers ?? [])),
    [currentModelOption, currentQuotaApiLocked],
  );
  const liveServiceTier = currentQuotaApiLocked || currentSupportedServiceTiers.length === 0
    ? ''
    : (resolvedCurrentRuntime.effectiveServiceTier ?? 'default');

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
          serviceTier: '',
        };
      }
      const nextModel = resolveDefaultModelForProvider(matchedProbe);
      if (nextModel) {
        return {
          model: nextModel,
          effort: resolveDefaultEffortForModel(matchedProbe, nextModel),
          serviceTier: resolveDefaultServiceTierForModel(matchedProbe, nextModel),
        };
      }
      if (provider === currentProvider) {
        const resolved = resolveEffectiveAgentRuntime(agent, matchedProbe);
        return {
          model: resolved.model ?? '',
          effort: resolved.reasoningEffort ?? '',
          serviceTier: resolved.effectiveServiceTier ?? '',
        };
      }
      return { model: '', effort: '', serviceTier: '' };
    },
    [agent, currentProvider],
  );

  const resolveDraftForHistoryEntry = useCallback(
    (
      entry: Pick<AgentSessionHistoryEntry, 'model' | 'reasoningEffort' | 'serviceTier'>,
      provider: SupportedAgentProvider,
      probesList: readonly AgentProviderProbeWithModels[],
    ) => {
      const matchedProbe = probesList.find((candidate) => candidate.provider === provider) ?? null;
      if (matchedProbe?.quotaAccountKind === 'api') {
        return {
          model: matchedProbe.quotaLockedModel?.trim() || matchedProbe.defaultModel?.trim() || '',
          effort: '',
          serviceTier: '',
        };
      }
      const selectable = resolveProviderSelectableModels(matchedProbe);
      const savedModel = typeof entry.model === 'string' ? entry.model.trim() : '';
      const savedEffort = typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort.trim() : '';
      const savedTier = normalizeServiceTier(entry.serviceTier) ?? '';

      const resolveTierForModel = (modelId: string): string => {
        const matchedOpt = selectable.find((candidate) => candidate.id === modelId) ?? null;
        const supportedTiers = matchedOpt?.supportedServiceTiers ?? [];
        if (supportedTiers.length === 0) return '';
        const validIds = resolveValidServiceTierSet(supportedTiers);
        if (savedTier && validIds.has(savedTier)) return savedTier;
        return resolveDefaultServiceTierForModel(matchedProbe, modelId);
      };

      if (savedModel) {
        const matchedModelOpt = selectable.find((candidate) => candidate.id === savedModel) ?? null;
        const supported = matchedModelOpt?.supportedReasoningEfforts ?? [];
        const effort = supported.length > 0
          ? (savedEffort && supported.includes(savedEffort)
              ? savedEffort
              : resolveDefaultEffortForModel(matchedProbe, savedModel))
          : savedEffort;
        return {
          model: savedModel,
          effort,
          serviceTier: resolveTierForModel(savedModel),
        };
      }

      // Legacy history row without recorded model: smoothly fall back to target engine defaults.
      const fallback = resolveDefaultDraftForProvider(provider, probesList);
      const fallbackOpt = selectable.find((candidate) => candidate.id === fallback.model) ?? null;
      const supported = fallbackOpt?.supportedReasoningEfforts ?? [];
      const effort = savedEffort
        ? (supported.length > 0
            ? (supported.includes(savedEffort) ? savedEffort : fallback.effort)
            : savedEffort)
        : fallback.effort;
      return {
        model: fallback.model,
        effort,
        serviceTier: resolveTierForModel(fallback.model),
      };
    },
    [resolveDefaultDraftForProvider],
  );

  const applyHistoryDraftBackfill = useCallback(
    (entry: AgentSessionHistoryEntry, forProvider: SupportedAgentProvider) => {
      if (draftProviderRef.current !== forProvider || pendingIntentRef.current === 'none') {
        return;
      }
      const matchedProbe = probesRef.current.find((candidate) => candidate.provider === forProvider) ?? null;
      if (matchedProbe?.quotaAccountKind === 'api') {
        return;
      }
      const resolved = resolveDraftForHistoryEntry(entry, forProvider, probesRef.current);
      const selectable = resolveProviderSelectableModels(matchedProbe);

      let nextModel = draftModelRef.current.trim();
      let modelWasBackfilled = false;
      if (!userEditedModelRef.current) {
        const resolvedOpt = selectable.find((candidate) => candidate.id === resolved.model) ?? null;
        const supportedEfforts = resolvedOpt?.supportedReasoningEfforts ?? [];
        const supportedTierIds = resolveValidServiceTierSet(resolvedOpt?.supportedServiceTiers);
        const keptEffort = draftEffortRef.current.trim();
        const keptTier = normalizeServiceTier(draftServiceTierRef.current) ?? '';
        const effortCompatible = !userEditedEffortRef.current || !keptEffort || !resolvedOpt || supportedEfforts.includes(keptEffort);
        const tierCompatible =
          !userEditedServiceTierRef.current
          || !keptTier
          || (supportedTierIds.size > 0 && supportedTierIds.has(keptTier));
        if (effortCompatible && tierCompatible) {
          nextModel = resolved.model;
          modelWasBackfilled = true;
          draftModelRef.current = nextModel;
          setDraftModel(nextModel);
        }
      }

      if (!userEditedEffortRef.current && (modelWasBackfilled || nextModel === resolved.model)) {
        draftEffortRef.current = resolved.effort;
        setDraftEffort(resolved.effort);
      }

      if (!userEditedServiceTierRef.current && (modelWasBackfilled || nextModel === resolved.model)) {
        draftServiceTierRef.current = resolved.serviceTier;
        setDraftServiceTier(resolved.serviceTier);
      }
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
            draftServiceTierRef.current = '';
            setDraftModel(locked);
            setDraftEffort('');
            setDraftServiceTier('');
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
            const validTierIds = resolveValidServiceTierSet(nextModelOpt?.supportedServiceTiers);
            const prevTier = normalizeServiceTier(draftServiceTierRef.current) ?? '';
            const nextServiceTier = !nextModel || validTierIds.size === 0
              ? ''
              : prevTier && validTierIds.has(prevTier)
                ? prevTier
                : resolveDefaultServiceTierForModel(matchedProbe, nextModel);
            draftModelRef.current = nextModel;
            draftEffortRef.current = nextEffort;
            draftServiceTierRef.current = nextServiceTier;
            setDraftModel(nextModel);
            setDraftEffort(nextEffort);
            setDraftServiceTier(nextServiceTier);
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
    if (nodeOffline) return;
    const cached = availableProvidersCacheByNode.get(targetNode);
    if (cached && cached.probes.length > 0) {
      if (hasInstalledProviderWithEmptyModels(cached.probes, activeProvider)) {
        void fetchAndCacheNodeProviderProbes(targetNode, selfPeerId, {
          retryEmptyProvider: activeProvider,
        });
        return;
      }
      if (!hasParentProvidedProbes && isNodeProviderProbesExpired(cached, Date.now(), activeProvider)) {
        void loadAvailableProviders(false, null, { silent: true });
      }
      return;
    }
    if (!hasParentProvidedProbes) {
      void loadAvailableProviders(false, null, { silent: false });
    }
  }, [activeProvider, hasParentProvidedProbes, loadAvailableProviders, nodeOffline, selfPeerId, targetNode]);

  // Scoped single-provider history fetch (used when user switches Engine directly in the 2×2 grid).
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

  // All-engine history fetch (no `provider` filter) when opening the `历史会话` panel directly.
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

  // Field 1: Engine options.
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

  // Field 2: Model options for the active (live or draft) engine.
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
      : liveModel;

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

  // Field 3: Reasoning Effort options scoped to the selected model.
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
      : liveEffort;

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

  // Field 4: Speed / Service Tier options (STRICTLY rendered only when selected model advertises supportedServiceTiers).
  const activeSupportedServiceTiers = useMemo<readonly ProviderServiceTierOption[]>(
    () => (isQuotaApiLocked ? [] : (activeModelOption?.supportedServiceTiers ?? [])),
    [activeModelOption, isQuotaApiLocked],
  );

  const activeServiceTierValue = useMemo(() => {
    if (isQuotaApiLocked || activeSupportedServiceTiers.length === 0) return '';
    const validIds = resolveValidServiceTierSet(activeSupportedServiceTiers);
    if (isSwitchPending) {
      const cleanDraft = normalizeServiceTier(draftServiceTier);
      if (cleanDraft && validIds.has(cleanDraft)) return cleanDraft;
      return resolveDefaultServiceTierForModel(activeProbe, activeModelValue) || 'default';
    }
    const cleanLive = normalizeServiceTier(liveServiceTier);
    return cleanLive && validIds.has(cleanLive) ? cleanLive : 'default';
  }, [
    activeModelValue,
    activeProbe,
    activeSupportedServiceTiers,
    draftServiceTier,
    isQuotaApiLocked,
    isSwitchPending,
    liveServiceTier,
  ]);

  const speedOptions = useMemo<FridaySelectOption[]>(() => {
    if (isQuotaApiLocked || activeSupportedServiceTiers.length === 0) return [];
    const list: FridaySelectOption[] = [{ value: 'default', label: '标准' }];
    for (const tier of activeSupportedServiceTiers) {
      const id = normalizeServiceTier(tier.id);
      if (!id || id === 'default') continue;
      const badge = formatServiceTierBadge(tier.description);
      list.push({
        value: id,
        label: tier.label?.trim() || formatServiceTierLabel(id),
        icon: <Zap aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-300" />,
        ...(badge ? { badge } : {}),
      });
    }
    return list;
  }, [activeSupportedServiceTiers, isQuotaApiLocked]);

  const showModelControl = loadingProbes || Boolean(activeModelValue) || modelOptions.length > 0;
  const showEffortControl = !isQuotaApiLocked && (effortOptions.length > 0 || Boolean(activeEffortValue));
  const showSpeedControl = !isQuotaApiLocked && activeSupportedServiceTiers.length > 0;
  const isSpeedAccelerated = showSpeedControl && isAcceleratedServiceTier(activeServiceTierValue);

  // Target-engine history resolution & fail-closed guards (when engine changed directly in the 2×2 grid).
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
    if (!isSessionOrEnginePending) return '__current__';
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
    isSessionOrEnginePending,
    pendingIntent,
    pickedHistoryEntry,
    resumableEntriesForTarget,
    selectedHistoryChoice,
  ]);

  const effectiveResumeHistoryId =
    isSessionOrEnginePending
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

  const hasSameEngineParamDiff =
    activeModelValue !== liveModel
    || activeEffortValue !== liveEffort
    || activeServiceTierValue !== liveServiceTier;

  const newBaseline = pendingIntent === 'new' ? newSessionBaselineRef.current : null;
  const isProviderChanged = isSwitchPending && (
    newBaseline ? activeProvider !== newBaseline.provider : activeProvider !== currentProvider
  );
  const isModelChanged = isSwitchPending && (
    newBaseline ? activeModelValue !== newBaseline.model : activeModelValue !== liveModel
  );
  const isEffortChanged = isSwitchPending && (
    newBaseline ? activeEffortValue !== newBaseline.effort : activeEffortValue !== liveEffort
  );
  const isServiceTierChanged = isSwitchPending && showSpeedControl && (
    newBaseline
      ? activeServiceTierValue !== newBaseline.serviceTier
      : activeServiceTierValue !== liveServiceTier
  );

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
    && (isSessionOrEnginePending || canUpdateSameEngine);
  const canSelectEffort =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !effectiveUpdatingRuntime
    && !loadingProbes
    && effortOptions.length > 0
    && (isSessionOrEnginePending || canUpdateSameEngine);
  const canSelectSpeed =
    !runtimeLockReason
    && !isQuotaApiLocked
    && !submitting
    && !effectiveUpdatingRuntime
    && !loadingProbes
    && speedOptions.length > 0
    && (isSessionOrEnginePending || canUpdateSameEngine);
  const canOpenHistory = !runtimeLockReason && !submitting && !effectiveUpdatingRuntime;
  const canClickNewSession = !runtimeLockReason && !submitting && !effectiveUpdatingRuntime;
  const canConfirmSwitch = isParamsOnlyPending
    ? (
        !runtimeLockReason
        && !submitting
        && !effectiveUpdatingRuntime
        && !loadingProbes
        && canUpdateSameEngine
        && hasSameEngineParamDiff
      )
    : (
        isSessionOrEnginePending
        && !runtimeLockReason
        && !submitting
        && !loadingProbes
        && !isHistoryPendingForTarget
        && !silentRefreshingHistory
        && !historyBlocksSubmit
        && (!hasProbesLoaded || isActiveProviderUsable)
      );

  const applySameEngineUpdate = useCallback(
    async (patch: {
      model?: string | null;
      reasoningEffort?: string | null;
      serviceTier?: string | null;
    }): Promise<boolean> => {
      if (onUpdateRuntime) {
        const result = await onUpdateRuntime(patch);
        return result !== false;
      }
      if (!agentsCtx || nodeOffline || isArchived) return false;
      setInternalUpdatingRuntime(true);
      setInternalRuntimeError(null);
      try {
        await agentsCtx.updateAgent(agent.id, patch, targetNode);
        return true;
      } catch (err: unknown) {
        const maybeApiErr = err as { status?: number; code?: string; message?: string } | null;
        if (maybeApiErr?.status === 409 || maybeApiErr?.code === 'AGENT_BUSY') {
          setInternalRuntimeError(maybeApiErr.message || RUNTIME_BUSY_LOCK_TITLE);
        } else {
          setInternalRuntimeError(err instanceof Error ? err.message : '更新模型或推理强度失败，请重试');
        }
        return false;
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

    const nextProbe = probeById.get(nextProvider) ?? null;
    if (
      nextProvider !== currentProvider
      && hasProbesLoaded
      && !(nextProbe && nextProbe.installed && nextProbe.supportsManagedAgent)
    ) {
      return;
    }

    // In explicit `new` session mode, changing engine keeps the `new` intent and loads the target engine's defaults.
    if (pendingIntentRef.current === 'new') {
      if (draftProviderRef.current === nextProvider) return;
      const { model: nextModel, effort: nextEffort, serviceTier: nextTier } =
        resolveDefaultDraftForProvider(nextProvider, effectiveProbes);
      draftProviderRef.current = nextProvider;
      draftModelRef.current = nextModel;
      draftEffortRef.current = nextEffort;
      draftServiceTierRef.current = nextTier;
      userEditedModelRef.current = false;
      userEditedEffortRef.current = false;
      userEditedServiceTierRef.current = false;
      setDraftProvider(nextProvider);
      setDraftModel(nextModel);
      setDraftEffort(nextEffort);
      setDraftServiceTier(nextTier);
      if (!hasProbesLoaded && nextProvider !== currentProvider) {
        void loadAvailableProviders(false, nextProvider);
      }
      return;
    }

    if (nextProvider === currentProvider) {
      if (pendingIntentRef.current === 'params') return;
      resetPendingSwitch();
      return;
    }

    const { model: nextModel, effort: nextEffort, serviceTier: nextTier } =
      resolveDefaultDraftForProvider(nextProvider, effectiveProbes);
    pendingIntentRef.current = 'engine';
    draftProviderRef.current = nextProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    draftServiceTierRef.current = nextTier;
    newSessionBaselineRef.current = null;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    userEditedServiceTierRef.current = false;
    selectedHistoryChoiceRef.current = { kind: 'auto' };
    setPendingIntent('engine');
    setDraftProvider(nextProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setDraftServiceTier(nextTier);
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
    const nextSupportedEfforts = nextModelOpt?.supportedReasoningEfforts ?? [];
    const nextValidTierIds = resolveValidServiceTierSet(nextModelOpt?.supportedServiceTiers);

    const prevEffort = (isSwitchPending ? draftEffortRef.current : liveEffort).trim();
    const nextEffort =
      nextSupportedEfforts.length === 0
        ? ''
        : prevEffort && nextSupportedEfforts.includes(prevEffort)
          ? prevEffort
          : resolveDefaultEffortForModel(activeProbe, trimmed);

    const prevTier = normalizeServiceTier(isSwitchPending ? draftServiceTierRef.current : liveServiceTier) ?? '';
    const nextServiceTier =
      nextValidTierIds.size === 0
        ? ''
        : prevTier && nextValidTierIds.has(prevTier)
          ? prevTier
          : resolveDefaultServiceTierForModel(activeProbe, trimmed);

    if (isSessionOrEnginePending) {
      userEditedModelRef.current = true;
      draftModelRef.current = trimmed;
      draftEffortRef.current = nextEffort;
      draftServiceTierRef.current = nextServiceTier;
      setDraftModel(trimmed);
      setDraftEffort(nextEffort);
      setDraftServiceTier(nextServiceTier);
      return;
    }

    if (trimmed === liveModel && nextEffort === liveEffort && nextServiceTier === liveServiceTier) {
      if (pendingIntentRef.current === 'params') {
        resetPendingSwitch();
      }
      return;
    }

    pendingIntentRef.current = 'params';
    draftProviderRef.current = currentProvider;
    draftModelRef.current = trimmed;
    draftEffortRef.current = nextEffort;
    draftServiceTierRef.current = nextServiceTier;
    newSessionBaselineRef.current = null;
    setPendingIntent('params');
    setDraftProvider(currentProvider);
    setDraftModel(trimmed);
    setDraftEffort(nextEffort);
    setDraftServiceTier(nextServiceTier);
  };

  const handleSelectEffort = (nextEffort: string) => {
    if (!canSelectEffort) return;
    const trimmed = nextEffort.trim();
    if (!trimmed) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    if (isSessionOrEnginePending) {
      userEditedEffortRef.current = true;
      draftEffortRef.current = trimmed;
      setDraftEffort(trimmed);
      return;
    }

    const baseModel = (isSwitchPending ? draftModelRef.current : liveModel).trim();
    const baseServiceTier = normalizeServiceTier(
      isSwitchPending ? draftServiceTierRef.current : liveServiceTier,
    ) ?? '';

    if (baseModel === liveModel && trimmed === liveEffort && baseServiceTier === liveServiceTier) {
      if (pendingIntentRef.current === 'params') {
        resetPendingSwitch();
      }
      return;
    }

    pendingIntentRef.current = 'params';
    draftProviderRef.current = currentProvider;
    draftModelRef.current = baseModel;
    draftEffortRef.current = trimmed;
    draftServiceTierRef.current = baseServiceTier;
    newSessionBaselineRef.current = null;
    setPendingIntent('params');
    setDraftProvider(currentProvider);
    setDraftModel(baseModel);
    setDraftEffort(trimmed);
    setDraftServiceTier(baseServiceTier);
  };

  const handleSelectSpeed = (nextSpeed: string) => {
    if (!canSelectSpeed) return;
    const trimmed = normalizeServiceTier(nextSpeed) ?? '';
    if (!trimmed) return;
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    onClearExternalError?.();

    if (isSessionOrEnginePending) {
      userEditedServiceTierRef.current = true;
      draftServiceTierRef.current = trimmed;
      setDraftServiceTier(trimmed);
      return;
    }

    const baseModel = (isSwitchPending ? draftModelRef.current : liveModel).trim();
    const baseEffort = (isSwitchPending ? draftEffortRef.current : liveEffort).trim();

    if (baseModel === liveModel && baseEffort === liveEffort && trimmed === liveServiceTier) {
      if (pendingIntentRef.current === 'params') {
        resetPendingSwitch();
      }
      return;
    }

    pendingIntentRef.current = 'params';
    draftProviderRef.current = currentProvider;
    draftModelRef.current = baseModel;
    draftEffortRef.current = baseEffort;
    draftServiceTierRef.current = trimmed;
    newSessionBaselineRef.current = null;
    setPendingIntent('params');
    setDraftProvider(currentProvider);
    setDraftModel(baseModel);
    setDraftEffort(baseEffort);
    setDraftServiceTier(trimmed);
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

    const { model: nextModel, effort: nextEffort, serviceTier: nextServiceTier } =
      resolveDraftForHistoryEntry(entry, entryProvider, effectiveProbes);
    const nextChoice: SelectedHistoryChoice = { kind: 'history', id: entry.id };
    pendingIntentRef.current = 'history';
    draftProviderRef.current = entryProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    draftServiceTierRef.current = nextServiceTier;
    newSessionBaselineRef.current = null;
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    userEditedServiceTierRef.current = false;
    selectedHistoryChoiceRef.current = nextChoice;
    setPendingIntent('history');
    setDraftProvider(entryProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setDraftServiceTier(nextServiceTier);
    setPickedHistoryEntry(entry);
    setSelectedHistoryChoice(nextChoice);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    setHistoryOpen(false);
    if (!hasProbesLoaded && entryProvider !== currentProvider) {
      void loadAvailableProviders(false, entryProvider);
    }
  };

  const handlePickNewSession = () => {
    if (!canClickNewSession) return;
    const targetProvider = activeProvider;
    const { model: nextModel, effort: nextEffort, serviceTier: nextServiceTier } =
      resolveDefaultDraftForProvider(targetProvider, effectiveProbes);
    userEditedModelRef.current = false;
    userEditedEffortRef.current = false;
    userEditedServiceTierRef.current = false;
    newSessionBaselineRef.current = {
      provider: targetProvider,
      model: nextModel,
      effort: nextEffort,
      serviceTier: nextServiceTier,
    };
    const nextChoice: SelectedHistoryChoice = { kind: 'new', explicit: true };
    pendingIntentRef.current = 'new';
    draftProviderRef.current = targetProvider;
    draftModelRef.current = nextModel;
    draftEffortRef.current = nextEffort;
    draftServiceTierRef.current = nextServiceTier;
    selectedHistoryChoiceRef.current = nextChoice;
    setPendingIntent('new');
    setDraftProvider(targetProvider);
    setDraftModel(nextModel);
    setDraftEffort(nextEffort);
    setDraftServiceTier(nextServiceTier);
    setPickedHistoryEntry(null);
    setSelectedHistoryChoice(nextChoice);
    setHistoryError(null);
    setConfirmedNewOnHistoryError(false);
    setSwitchError(null);
    setInternalRuntimeError(null);
    setResumeFailedHint(false);
    setHistoryOpen(false);
    onClearExternalError?.();
  };

  const handleCancelSwitch = () => {
    if (submitting || effectiveUpdatingRuntime) return;
    setHistoryOpen(false);
    resetPendingSwitch();
    onClearExternalError?.();
  };

  const handleManualRefresh = () => {
    if (runtimeLockReason || loadingProbes || submitting || effectiveUpdatingRuntime) return;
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

    if (isParamsOnlyPending) {
      const modelChanged = activeModelValue !== liveModel;
      const effortChanged = activeEffortValue !== liveEffort;
      const serviceTierChanged = activeServiceTierValue !== liveServiceTier;
      const effectiveModel = activeModelValue || agent.model?.trim() || resolvedCurrentRuntime.model?.trim() || null;
      const patch: {
        model?: string | null;
        reasoningEffort?: string | null;
        serviceTier?: string | null;
      } = {};
      if (modelChanged) {
        patch.model = activeModelValue || null;
        patch.reasoningEffort = activeSupportedEfforts.length === 0 ? null : (activeEffortValue || null);
      } else if (effortChanged) {
        if (effectiveModel) patch.model = effectiveModel;
        patch.reasoningEffort = activeEffortValue || null;
      }
      if (serviceTierChanged) {
        if (effectiveModel && patch.model === undefined) patch.model = effectiveModel;
        patch.serviceTier = activeSupportedServiceTiers.length === 0 ? null : (activeServiceTierValue || null);
      } else if (modelChanged && activeSupportedServiceTiers.length === 0 && agent.serviceTier) {
        patch.serviceTier = null;
      }

      setSubmitting(true);
      setSwitchError(null);
      setInternalRuntimeError(null);
      setResumeFailedHint(false);
      setHistoryOpen(false);

      try {
        const ok = await applySameEngineUpdate(patch);
        if (submitSeqRef.current !== seq) return;
        if (ok) {
          resetPendingSwitch();
        }
      } finally {
        if (submitSeqRef.current === seq) {
          setSubmitting(false);
        }
      }
      return;
    }

    const submittedAgentId = agent.id;
    const submittedNode = targetNode;
    const boundModel = activeModelValue.trim();
    const boundEffort = activeEffortValue.trim();
    const boundServiceTier = activeServiceTierValue.trim();
    const boundResumeId = effectiveResumeHistoryId;
    const isSameProviderSwitch = draftProvider === currentProvider;
    const isNewSessionSwitch = !boundResumeId && pendingIntent === 'new';

    const shouldSendServiceTier =
      (activeSupportedServiceTiers.length > 0 && Boolean(boundServiceTier))
      || (activeSupportedServiceTiers.length === 0 && Boolean(agent.serviceTier || resolvedPendingHistoryEntry?.serviceTier));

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
      ...(shouldSendServiceTier
        ? { serviceTier: activeSupportedServiceTiers.length > 0 ? boundServiceTier : null }
        : {}),
      ...(isSameProviderSwitch ? {} : { generateHandoff: true, wakeForHandoff: true }),
      ...(boundResumeId ? { resumeHistoryId: boundResumeId } : {}),
      ...(isNewSessionSwitch ? { createNewSession: true } : {}),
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

  const currentSessionModelSummary = currentQuotaApiLocked
    ? (currentQuotaLockedModel ?? '')
    : formatHistoryModelSummary(resolvedCurrentRuntime.model, resolvedCurrentRuntime.reasoningEffort);
  const currentSessionHasFastBadge =
    !currentQuotaApiLocked && isAcceleratedServiceTier(resolvedCurrentRuntime.effectiveServiceTier);
  const currentSessionSpeedLabel = currentSessionHasFastBadge
    ? formatServiceTierLabel(resolvedCurrentRuntime.effectiveServiceTier, currentSupportedServiceTiers)
    : '';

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
        serviceTier: currentQuotaApiLocked ? null : resolvedCurrentRuntime.effectiveServiceTier,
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
    resolvedCurrentRuntime.effectiveServiceTier,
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

  const pendingTargetShortId = resolvedPendingHistoryEntry
    ? shortSessionCode(resolvedPendingHistoryEntry.sessionId, resolvedPendingHistoryEntry.id)
    : '';

  // Structured diff tokens for the unified bottom confirmation bar.
  const paramDiffItems = useMemo<DiffItem[]>(() => {
    if (!isSwitchPending || pendingIntent === 'new') return [];
    const items: DiffItem[] = [];
    if (activeProvider !== currentProvider) {
      items.push({
        key: 'provider',
        label: '引擎',
        from: getProviderDisplayLabel(currentProvider),
        to: getProviderDisplayLabel(activeProvider),
        toAccent: 'blue',
      });
    }
    if (resolvedPendingHistoryEntry) {
      items.push({
        key: 'session',
        label: '会话',
        from: currentShortId || '未绑定',
        to: pendingTargetShortId || resolvedPendingHistoryEntry.id,
        toAccent: 'blue',
      });
    }
    if (isParamsOnlyPending || activeProvider === currentProvider) {
      if (activeModelValue !== liveModel) {
        items.push({
          key: 'model',
          label: '模型',
          from: getModelDisplayLabel(currentProbe, liveModel),
          to: getModelDisplayLabel(activeProbe, activeModelValue),
          toAccent: 'blue',
        });
      }
      if (activeEffortValue !== liveEffort) {
        items.push({
          key: 'effort',
          label: '推理强度',
          from: liveEffort || '无',
          to: activeEffortValue || '无',
          toAccent: 'blue',
        });
      }
      if (activeServiceTierValue !== liveServiceTier) {
        items.push({
          key: 'speed',
          label: '速度',
          from: formatSpeedDiffValue(liveServiceTier, currentSupportedServiceTiers),
          to: formatSpeedDiffValue(activeServiceTierValue, activeSupportedServiceTiers),
          toAccent: isAcceleratedServiceTier(activeServiceTierValue) ? 'gold' : 'blue',
        });
      }
    } else if (showSpeedControl && isAcceleratedServiceTier(activeServiceTierValue)) {
      items.push({
        key: 'speed',
        label: '速度',
        from: formatSpeedDiffValue(liveServiceTier, currentSupportedServiceTiers),
        to: formatSpeedDiffValue(activeServiceTierValue, activeSupportedServiceTiers),
        toAccent: 'gold',
      });
    }
    return items;
  }, [
    activeEffortValue,
    activeModelValue,
    activeProbe,
    activeProvider,
    activeServiceTierValue,
    activeSupportedServiceTiers,
    currentProbe,
    currentProvider,
    currentShortId,
    currentSupportedServiceTiers,
    isParamsOnlyPending,
    isSwitchPending,
    liveEffort,
    liveModel,
    liveServiceTier,
    pendingIntent,
    pendingTargetShortId,
    resolvedPendingHistoryEntry,
    showSpeedControl,
  ]);

  const confirmTopicHeadline = resolvedPendingHistoryEntry
    ? buildEntryDisplayTitle(resolvedPendingHistoryEntry, duplicatePanelTitleSet)
    : null;

  const confirmCurrentReassurance =
    isSessionOrEnginePending && pendingIntent !== 'new'
      ? `仍在使用 ${getProviderDisplayLabel(currentProvider)}${currentShortId ? ` · ${currentShortId}` : ''}`
      : null;

  const confirmPrimaryLabel = pendingIntent === 'new'
    ? (submitting ? '创建中…' : '新建并切换')
    : isParamsOnlyPending
      ? (effectiveUpdatingRuntime || submitting ? '应用中…' : '应用更改')
      : (submitting ? '切换中…' : '应用更改');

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
            placeholder="搜索内容、会话 ID、引擎、模型或速度"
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
                {currentSessionHasFastBadge && (
                  <span
                    data-testid={`${testIdPrefix}-runtime-history-current-speed`}
                    className="inline-flex items-center gap-0.5 rounded-[2px] bg-[var(--gba-warm)] px-1 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] dark:text-amber-300"
                  >
                    <Zap aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                    <span>{currentSessionSpeedLabel}</span>
                  </span>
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
            const entryHasFastBadge = isAcceleratedServiceTier(entry.serviceTier);
            const entrySpeedLabel = entryHasFastBadge ? formatServiceTierLabel(entry.serviceTier) : '';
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
                      {entryHasFastBadge && (
                        <span
                          data-testid={`${testIdPrefix}-runtime-history-speed-${entry.id}`}
                          className="inline-flex items-center gap-0.5 rounded-[2px] bg-[var(--gba-warm)] px-1 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] dark:text-amber-300"
                        >
                          <Zap aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                          <span>{entrySpeedLabel}</span>
                        </span>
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
                    {entryHasFastBadge && (
                      <span
                        data-testid={`${testIdPrefix}-runtime-history-speed-${entry.id}`}
                        className="inline-flex items-center gap-0.5 rounded-[2px] bg-[var(--gba-warm)] px-1 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] dark:text-amber-300"
                      >
                        <Zap aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                        <span>{entrySpeedLabel}</span>
                      </span>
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
    </div>
  ) : null;

  return (
    <div
      ref={cardRef}
      role="group"
      aria-label="会话、引擎、模型、推理强度与速度控制"
      data-testid={`${testIdPrefix}-runtime-control-card`}
      data-mega-theme={megaTheme}
      data-shiny-active={activeShiny ? 'true' : 'false'}
      data-runtime-locked={runtimeLockReason ? 'true' : 'false'}
      data-quota-api-locked={isQuotaApiLocked ? 'true' : 'false'}
      data-switch-pending={isSwitchPending ? 'true' : 'false'}
      data-pending-intent={pendingIntent}
      className={`w-full p-px transition-colors [clip-path:var(--gba-cut)] ${
        isSwitchPending
          ? 'bg-primary/75 dark:bg-primary/80'
          : 'bg-[var(--surface-hairline)] dark:bg-[#3c4553]'
      }`}
    >
      <div className="flex w-full flex-col bg-[var(--surface-card)] text-[12px] [clip-path:var(--gba-cut)]">
        <span data-testid={`${testIdPrefix}-provider-badge`} className="sr-only">
          {resolvedCurrentRuntime.provider}
        </span>
        {modelSummary && (
          <span data-testid={`${testIdPrefix}-model-badge`} className="sr-only">
            {modelSummary}
          </span>
        )}

        {/* Row 1: Session Header Bar */}
        <div
          data-testid={`${testIdPrefix}-runtime-row-header`}
          className={`flex min-h-[38px] items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3 py-1.5 ${
            runtimeLockReason ? 'text-muted-foreground' : ''
          }`}
        >
          {pendingIntent === 'new' ? (
            <>
              <div
                data-testid={`${testIdPrefix}-runtime-session-label`}
                className="flex min-w-0 items-center gap-1.5 text-[12px] font-semibold text-foreground"
              >
                <SquarePen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary dark:text-[var(--gba-blue)]" />
                <span className="truncate">新建会话</span>
              </div>
              {currentShortId && (
                <span
                  data-testid={`${testIdPrefix}-runtime-new-session-current`}
                  className="shrink-0 text-[11.5px] text-muted-foreground"
                >
                  仍在使用 <span className="font-mono">{currentShortId}</span>
                </span>
              )}
            </>
          ) : (
            <>
              <div
                data-testid={`${testIdPrefix}-runtime-session-label`}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px]"
              >
                <MessageSquareText
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 shrink-0 ${
                    isSessionOrEnginePending
                      ? 'text-primary dark:text-[var(--gba-blue)]'
                      : 'text-muted-foreground/80'
                  }`}
                />
                {isSessionOrEnginePending ? (
                  isHistoryPendingForTarget ? (
                    <span className="truncate font-medium text-primary dark:text-[var(--gba-blue)]">
                      检测历史会话中…
                    </span>
                  ) : effectiveResumeHistoryId ? (
                    <span className="flex min-w-0 items-center gap-1.5 truncate font-medium text-primary dark:text-[var(--gba-blue)]">
                      <span className="shrink-0">待切换</span>
                      {' '}
                      <span className="truncate font-mono text-[11.5px]">
                        {pendingTargetShortId || effectiveResumeHistoryId}
                      </span>
                    </span>
                  ) : (
                    <span className="truncate font-medium text-primary dark:text-[var(--gba-blue)]">
                      待切换 · 新建会话
                    </span>
                  )
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    <span className="shrink-0 font-semibold text-foreground">当前会话</span>
                    {' '}
                    <span className="truncate font-mono text-[11.5px] text-muted-foreground">
                      {currentShortId || '未绑定'}
                    </span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-runtime-history`}
                  data-value={effectiveSelectedHistoryValue === '__stale__' ? '' : effectiveSelectedHistoryValue}
                  aria-haspopup="listbox"
                  aria-expanded={historyOpen}
                  disabled={!canOpenHistory}
                  title={runtimeLockReason ?? '查看并切换历史会话'}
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
                      <History aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      <span>历史会话</span>
                    </>
                  )}
                </button>

                {!lockInlineCopy && (
                  <>
                    <span aria-hidden="true" className="h-3 w-px bg-[var(--surface-hairline)]" />
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-runtime-new-session-btn`}
                      disabled={!canClickNewSession}
                      title="新建会话（可先调整引擎、模型与参数再确认）"
                      onClick={handlePickNewSession}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-[2px] px-1.5 py-0.5 text-[11.5px] font-medium text-primary transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-45 dark:text-[var(--gba-blue)]"
                    >
                      <Plus aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      <span>新建会话</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  data-testid={`${testIdPrefix}-runtime-refresh-btn`}
                  disabled={Boolean(runtimeLockReason) || loadingProbes || submitting || effectiveUpdatingRuntime}
                  onClick={handleManualRefresh}
                  aria-label="刷新引擎与模型探测"
                  title={runtimeLockReason ?? '重新探测当前节点的可用引擎与模型'}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`h-3 w-3 ${loadingProbes || silentRefreshing ? 'animate-spin' : ''}`}
                  />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Row 2: Labeled 2×2 Parameter Grid (Engine / Model / Reasoning Effort / Speed) */}
        <div
          data-testid={`${testIdPrefix}-runtime-params-grid`}
          className={`grid grid-cols-2 gap-2 px-3 py-2.5 ${runtimeLockReason ? 'text-muted-foreground' : ''}`}
        >
          {/* Field 1: Engine */}
          <div
            data-testid={`${testIdPrefix}-runtime-field-engine`}
            data-changed={isProviderChanged ? 'true' : 'false'}
            className="flex min-w-0 flex-col gap-1"
          >
            <span className="text-[11px] font-medium leading-none text-muted-foreground">引擎</span>
            <FridaySelect
              variant="default"
              size="sm"
              data-testid={`${testIdPrefix}-runtime-engine`}
              ariaLabel="选择底层引擎"
              title={
                runtimeLockReason
                  ?? `当前引擎 ${getProviderDisplayLabel(activeProvider)}（修改后在底部确认生效）`
              }
              value={activeProvider}
              options={engineOptions}
              disabled={!canSelectEngine}
              onChange={handleSelectEngine}
              className={`w-full font-medium ${
                isProviderChanged
                  ? `${DIRTY_SELECT_CLASS} text-primary dark:text-[var(--gba-blue)]`
                  : 'text-foreground'
              }`}
            />
          </div>

          {/* Field 2: Model */}
          {showModelControl && (
            <div
              data-testid={`${testIdPrefix}-runtime-field-model`}
              data-changed={isModelChanged ? 'true' : 'false'}
              className="flex min-w-0 flex-col gap-1"
            >
              <span className="text-[11px] font-medium leading-none text-muted-foreground">模型</span>
              <FridaySelect
                variant="default"
                size="sm"
                data-testid={`${testIdPrefix}-runtime-model`}
                ariaLabel="选择模型"
                title={
                  runtimeLockReason
                    ?? quotaLockNotice
                    ?? (loadingProbes
                      ? '正在检测可用模型…'
                      : modelOptions.length === 0
                        ? '当前引擎无可选模型'
                        : `模型 ${activeModelValue || '—'}（修改后在底部确认生效）`)
                }
                placeholder={loadingProbes ? '检测中…' : activeModelValue || '—'}
                value={activeModelValue}
                options={modelOptions}
                disabled={!canSelectModel}
                onChange={handleSelectModel}
                className={`w-full font-mono text-[11.5px] ${
                  isModelChanged
                    ? `${DIRTY_SELECT_CLASS} text-primary dark:text-[var(--gba-blue)]`
                    : 'text-foreground/95'
                }`}
              />
            </div>
          )}

          {/* Field 3: Reasoning Effort */}
          {showEffortControl && (
            <div
              data-testid={`${testIdPrefix}-runtime-field-effort`}
              data-changed={isEffortChanged ? 'true' : 'false'}
              className="flex min-w-0 flex-col gap-1"
            >
              <span className="text-[11px] font-medium leading-none text-muted-foreground">推理强度</span>
              <FridaySelect
                variant="default"
                size="sm"
                data-testid={`${testIdPrefix}-runtime-effort`}
                ariaLabel="选择推理强度"
                title={
                  runtimeLockReason
                    ?? quotaLockNotice
                    ?? (loadingProbes
                      ? '正在检测推理强度…'
                      : `推理强度 ${activeEffortValue || '—'}（修改后在底部确认生效）`)
                }
                placeholder={activeEffortValue || '—'}
                value={activeEffortValue}
                options={effortOptions}
                disabled={!canSelectEffort}
                onChange={handleSelectEffort}
                className={`w-full font-mono text-[11.5px] ${
                  isEffortChanged
                    ? `${DIRTY_SELECT_CLASS} font-semibold text-primary dark:text-[var(--gba-blue)]`
                    : activeShiny && effectiveMegaForm
                      ? 'font-semibold text-amber-700 dark:text-amber-300'
                      : activeEffortValue
                        ? 'font-medium text-foreground/90'
                        : 'text-muted-foreground'
                }`}
              />
            </div>
          )}

          {/* Field 4: Speed / Service Tier (ONLY shown when selected model advertises supportedServiceTiers) */}
          {showSpeedControl && (
            <div
              data-testid={`${testIdPrefix}-runtime-field-speed`}
              data-changed={isServiceTierChanged ? 'true' : 'false'}
              data-accelerated={isSpeedAccelerated ? 'true' : 'false'}
              className="flex min-w-0 flex-col gap-1"
            >
              <span className="text-[11px] font-medium leading-none text-muted-foreground">速度</span>
              <FridaySelect
                variant="default"
                size="sm"
                data-testid={`${testIdPrefix}-runtime-speed`}
                ariaLabel="选择响应速度"
                title={
                  runtimeLockReason
                    ?? `速度 ${formatSpeedDiffValue(activeServiceTierValue, activeSupportedServiceTiers)}（修改后在底部确认生效）`
                }
                value={activeServiceTierValue}
                options={speedOptions}
                disabled={!canSelectSpeed}
                onChange={handleSelectSpeed}
                className={`w-full text-[11.5px] ${
                  isServiceTierChanged ? DIRTY_SELECT_CLASS : ''
                } ${
                  isSpeedAccelerated
                    ? 'font-semibold text-amber-600 dark:text-amber-300'
                    : isServiceTierChanged
                      ? 'font-semibold text-primary dark:text-[var(--gba-blue)]'
                      : 'text-foreground/90'
                }`}
              />
            </div>
          )}
        </div>

        {/* Row 3: Unified Bottom Diff Preview & Confirmation Bar */}
        {isSwitchPending && (
          <div
            data-testid={`${testIdPrefix}-runtime-confirm-strip`}
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:color-mix(in_srgb,var(--gba-blue)_28%,var(--surface-hairline))] bg-[color-mix(in_srgb,var(--gba-blue)_7%,var(--surface-card))] px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div
                data-testid={`${testIdPrefix}-runtime-confirm-target`}
                className="text-[11.5px] leading-snug text-foreground"
              >
                {pendingIntent === 'new' ? (
                  <span>
                    {activeProvider !== currentProvider
                      ? `引擎 ${getProviderDisplayLabel(currentProvider)} → ${getProviderDisplayLabel(activeProvider)} · `
                      : ''}
                    {currentShortId ? '原会话保留在历史里' : '将创建全新会话'}
                  </span>
                ) : isHistoryPendingForTarget ? (
                  <span>正在检查 {getProviderDisplayLabel(activeProvider)} 历史会话…</span>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {paramDiffItems.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        {paramDiffItems.map((item, idx) => (
                          <Fragment key={item.key}>
                            {idx > 0 && <span aria-hidden="true" className="text-muted-foreground/60">·</span>}
                            <span className="inline-flex items-center gap-1">
                              <span className="text-muted-foreground">{item.label}</span>
                              <span className="font-medium text-foreground/85">{item.from}</span>
                              <span aria-hidden="true" className="text-muted-foreground">→</span>
                              <span
                                className={`font-semibold ${
                                  item.toAccent === 'gold'
                                    ? 'text-amber-600 dark:text-amber-300'
                                    : 'text-primary dark:text-[var(--gba-blue)]'
                                }`}
                              >
                                {item.to}
                              </span>
                            </span>
                          </Fragment>
                        ))}
                      </div>
                    ) : (
                      <span>用 {getProviderDisplayLabel(activeProvider)} 新建会话</span>
                    )}
                    {confirmTopicHeadline && (
                      <div
                        className="truncate text-[11px] font-medium text-foreground/90"
                        title={confirmTopicHeadline}
                      >
                        {confirmTopicHeadline}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {confirmCurrentReassurance && (
                <div
                  data-testid={`${testIdPrefix}-runtime-confirm-current`}
                  className="mt-0.5 truncate text-[10.5px] text-muted-foreground"
                >
                  {confirmCurrentReassurance}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid={`${testIdPrefix}-runtime-switch-cancel`}
                disabled={submitting || effectiveUpdatingRuntime}
                onClick={handleCancelSwitch}
                className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>取消</span>
              </button>
              <button
                type="button"
                data-testid={`${testIdPrefix}-runtime-switch-confirm`}
                disabled={!canConfirmSwitch}
                onClick={() => void handleConfirmSwitch()}
                className="friday-gba-btn-primary inline-flex h-7 items-center gap-1 px-3 text-[11.5px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>{confirmPrimaryLabel}</span>
              </button>
            </div>
          </div>
        )}

        {/* Conditional Quota API Account Lock Strip */}
        {quotaLockNotice && (
          <div
            data-testid={`${testIdPrefix}-runtime-quota-lock`}
            className="flex items-center gap-1.5 border-t border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-3 py-1.5 text-[11px] text-muted-foreground"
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
            className="flex flex-col gap-1.5 border-t border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200"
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
            className="flex flex-col gap-0.5 border-t border-destructive/25 bg-destructive/10 px-3 py-2 text-[11px] text-destructive"
          >
            <span className="inline-flex items-start gap-1.5 leading-snug">
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{inlineErrorText}</span>
            </span>
            {resumeFailedHint && (
              <span data-testid={`${testIdPrefix}-runtime-resume-hint`} className="pl-5 text-[10.5px] opacity-85">
                未静默新建会话，请重试或点击「+ 新建会话」。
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
