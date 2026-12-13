import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowLeftRight, Check, RefreshCw, WifiOff } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AgentProviderSwitchError,
  isAgentBusyConfirmError,
  normalizeProviderProbeList,
  type AgentProviderProbeWithModels,
  type AgentRecord,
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
    return err.message || '引擎切换失败，请重试';
  }
  return err instanceof Error ? err.message : '引擎切换失败，请重试';
}

type BusyConfirmSnapshot = {
  message: string;
  provider: SupportedAgentProvider;
  model: string;
  reasoningEffort: string;
};

type CachedProviderProbes = {
  probes: AgentProviderProbeWithModels[];
  cachedAt: number;
};

// Module-level per-node probe cache so reopening the switch-engine modal renders cached
// engines & model dropdowns immediately while silently refreshing in the background.
const availableProvidersCacheByNode = new Map<string, CachedProviderProbes>();

/** Test-only helper to clear the per-node available-provider probe cache between unit tests. */
export function __resetAvailableProvidersCacheForTests(): void {
  availableProvidersCacheByNode.clear();
}

/** Modal for hot-swapping an Agent's underlying coding CLI engine with automatic silent handoff & busy-interrupt confirmation. */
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
  const [submitting, setSubmitting] = useState(false);
  const [busyConfirm, setBusyConfirm] = useState<BusyConfirmSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const probeSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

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
          setTargetProvider(desiredTarget);
        } else {
          setTargetProvider(usableTargets[0]?.provider ?? null);
          setTargetModel('');
          setTargetReasoningEffort('');
          setBusyConfirm(null);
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
    [currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  // Initialize form state ONLY on open: false -> true transitions so background live-status
  // updates (alive/busy flips) never wipe the user's selected engine or 409 confirm state.
  // When per-node cache hits, render cached engines & dropdowns immediately and silently refresh in background.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    wasOpenRef.current = open;
    if (justClosed) {
      probeSeqRef.current += 1;
      setLoadingProbes(false);
      setSilentRefreshing(false);
      return;
    }
    if (!justOpened) return;

    setBusyConfirm(null);
    setErrorMessage(null);
    setProbeError(null);
    setTargetModel('');
    setTargetReasoningEffort('');

    if (nodeOffline) {
      setProbes([]);
      setTargetProvider(null);
      targetProviderRef.current = null;
      setLoadingProbes(false);
      setSilentRefreshing(false);
      return;
    }

    const cached = availableProvidersCacheByNode.get(targetNode);
    if (cached && cached.probes.length > 0) {
      const usableTargets = cached.probes.filter(
        (entry) =>
          entry.installed
          && entry.supportsManagedAgent
          && entry.provider !== currentProvider,
      );
      const initialTarget = usableTargets[0]?.provider ?? null;
      probesRef.current = cached.probes;
      setProbes(cached.probes);
      setTargetProvider(initialTarget);
      targetProviderRef.current = initialTarget;
      setLoadingProbes(false);
      void loadAvailableProviders(false, initialTarget, { silent: true });
    } else {
      probesRef.current = [];
      setProbes([]);
      setTargetProvider(null);
      targetProviderRef.current = null;
      setSilentRefreshing(false);
      void loadAvailableProviders(false, null, { silent: false });
    }
  }, [currentProvider, loadAvailableProviders, nodeOffline, open, targetNode]);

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

  const activeBusyConfirm = useMemo(() => {
    if (!busyConfirm || !targetProvider || loadingProbes) return null;
    if (
      busyConfirm.provider !== targetProvider
      || busyConfirm.model !== effectiveModel
      || busyConfirm.reasoningEffort !== effectiveEffort
    ) {
      return null;
    }
    return busyConfirm;
  }, [busyConfirm, effectiveEffort, effectiveModel, loadingProbes, targetProvider]);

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

  const handleSelectTargetProvider = (providerId: SupportedAgentProvider) => {
    if (providerId === targetProvider) {
      setErrorMessage(null);
      return;
    }
    setTargetProvider(providerId);
    setTargetModel('');
    setTargetReasoningEffort('');
    setBusyConfirm(null);
    setErrorMessage(null);
    void loadAvailableProviders(false, providerId);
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
    if (!targetProvider || submitting || nodeOffline || loadingProbes) return;

    const boundTarget = forceInterrupt
      ? activeBusyConfirm
      : {
          provider: targetProvider,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
        };
    if (!boundTarget) return;

    setSubmitting(true);
    setErrorMessage(null);
    if (forceInterrupt) {
      setBusyConfirm(null);
    }

    const payload: SwitchAgentProviderInput = {
      targetProvider: boundTarget.provider,
      ...(boundTarget.model ? { model: boundTarget.model } : {}),
      ...(boundTarget.reasoningEffort ? { reasoningEffort: boundTarget.reasoningEffort } : {}),
      generateHandoff: true,
      wakeForHandoff: true,
      ...(forceInterrupt ? { forceInterrupt: true } : {}),
    };

    try {
      const result = agentsCtx
        ? await agentsCtx.switchAgentProvider(agent.id, payload, targetNode)
        : await submitSwitchAgentProvider(agent.id, payload, targetNode, selfPeerId);
      if (!agentsCtx && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: {
              agentId: agent.id,
              nodeId: targetNode,
              provider: result.agent?.provider,
              sessionId: result.agent?.sessionId ?? null,
              previousSessionId: result.switchResult?.archivedSessionId ?? null,
            },
          }),
        );
      }
      onSwitched?.(result);
      onClose();
    } catch (err) {
      if (!forceInterrupt && isAgentBusyConfirmError(err)) {
        setBusyConfirm({
          message: err.message || '该成员当前正在执行任务，强制切换将立即中断正在运行的 CLI 进程。',
          provider: boundTarget.provider,
          model: boundTarget.model,
          reasoningEffort: boundTarget.reasoningEffort,
        });
      } else {
        setBusyConfirm(null);
        setErrorMessage(getSwitchErrorMessage(err));
      }
    } finally {
      setSubmitting(false);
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
                  disabled={loadingProbes || submitting || nodeOffline}
                  onClick={() => void loadAvailableProviders(true)}
                  className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingProbes || silentRefreshing ? 'animate-spin' : ''}`} />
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
            </div>
          )}

          {/* Busy 409 secondary confirmation warning (strictly bound to original provider/model/effort snapshot) */}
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
                  disabled={submitting || nodeOffline || loadingProbes || !activeBusyConfirm}
                  onClick={() => void executeSwitch(true)}
                  className="bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity [clip-path:var(--gba-cut-sm)] hover:opacity-90 disabled:opacity-45"
                >
                  {submitting ? '强制切换中…' : '强制中断并切换'}
                </button>
              </div>
            </div>
          )}

          {/* Regular error */}
          {errorMessage && (
            <div
              role="alert"
              data-testid="switch-provider-error"
              className="friday-gba-card bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errorMessage}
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
            disabled={submitting || nodeOffline || loadingProbes || !targetProvider || Boolean(activeBusyConfirm)}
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
