import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw, WifiOff } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AgentProviderSwitchError,
  formatReasoningEffortLabel,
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
  /** True when the agent is currently online/alive or busy; controls the smart default of `wakeForHandoff`. */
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

/** Modal for hot-swapping an Agent's underlying coding CLI engine with handoff digest & busy-interrupt confirmation. */
export default function AgentSwitchProviderModal({
  open,
  agent,
  isOnlineOrBusy,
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
  const defaultWakeChecked = isOnlineOrBusy ?? Boolean(agent.alive || agent.busy);
  const defaultWakeCheckedRef = useRef(defaultWakeChecked);
  defaultWakeCheckedRef.current = defaultWakeChecked;

  const [probes, setProbes] = useState<AgentProviderProbeWithModels[]>([]);
  const [loadingProbes, setLoadingProbes] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [targetProvider, setTargetProvider] = useState<SupportedAgentProvider | null>(null);
  const targetProviderRef = useRef<SupportedAgentProvider | null>(targetProvider);
  targetProviderRef.current = targetProvider;
  const [targetModel, setTargetModel] = useState<string>('');
  const [targetReasoningEffort, setTargetReasoningEffort] = useState<string>('');
  const [unavailableExpanded, setUnavailableExpanded] = useState(false);
  const [handoffExpanded, setHandoffExpanded] = useState(false);
  const [generateHandoff, setGenerateHandoff] = useState(true);
  const [wakeForHandoff, setWakeForHandoff] = useState(defaultWakeChecked);
  const [submitting, setSubmitting] = useState(false);
  const [busyConfirmMessage, setBusyConfirmMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const probeSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  const loadAvailableProviders = useCallback(
    async (refresh = false) => {
      if (nodeOffline) {
        setLoadingProbes(false);
        return;
      }
      const seq = ++probeSeqRef.current;
      setLoadingProbes(true);
      setProbeError(null);
      try {
        const response = await api.providers.available(
          isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
          refresh ? { refresh: true } : undefined,
        );
        if (probeSeqRef.current !== seq) return;
        if (!response?.ok) {
          setProbeError(`检测节点可用引擎失败（HTTP ${response?.status ?? 'ERR'}）`);
          return;
        }
        const payload = await response.json().catch(() => null);
        if (probeSeqRef.current !== seq) return;
        const { probes: normalized } = normalizeProviderProbeList(payload);
        setProbes(normalized);

        const usableTargets = normalized.filter(
          (entry) =>
            entry.installed
            && entry.supportsManagedAgent
            && entry.provider !== currentProvider,
        );
        const prevTarget = targetProviderRef.current;
        if (!prevTarget || !usableTargets.some((entry) => entry.provider === prevTarget)) {
          setTargetProvider(usableTargets[0]?.provider ?? null);
          setTargetModel('');
          setTargetReasoningEffort('');
        }
      } catch (err) {
        if (probeSeqRef.current !== seq) return;
        setProbeError(err instanceof Error ? err.message : '无法获取当前节点的引擎列表');
      } finally {
        if (probeSeqRef.current === seq) {
          setLoadingProbes(false);
        }
      }
    },
    [currentProvider, nodeOffline, selfPeerId, targetNode],
  );

  // Initialize form state ONLY on open: false -> true transitions so background live-status
  // updates (alive/busy flips) never wipe the user's selected engine or 409 confirm state.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;

    setGenerateHandoff(true);
    setWakeForHandoff(defaultWakeCheckedRef.current);
    setBusyConfirmMessage(null);
    setErrorMessage(null);
    setUnavailableExpanded(false);
    setHandoffExpanded(false);
    setTargetProvider(null);
    setTargetModel('');
    setTargetReasoningEffort('');
    void loadAvailableProviders(false);
  }, [loadAvailableProviders, open]);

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

  const { installedTargets, unavailableTargets } = useMemo(() => {
    const installed: Array<{ provider: SupportedAgentProvider; probe: AgentProviderProbeWithModels }> = [];
    const unavailable: Array<{ provider: SupportedAgentProvider; probe: AgentProviderProbeWithModels | null }> = [];
    for (const providerId of MANAGED_AGENT_PROVIDER_ORDER) {
      if (providerId === currentProvider) continue;
      const probe = probeById.get(providerId) ?? null;
      if (probe && probe.installed && probe.supportsManagedAgent) {
        installed.push({ provider: providerId, probe });
      } else {
        unavailable.push({ provider: providerId, probe });
      }
    }
    return { installedTargets: installed, unavailableTargets: unavailable };
  }, [currentProvider, probeById]);

  const targetModels = useMemo(
    () => (targetProvider ? (probeById.get(targetProvider)?.models ?? []) : []),
    [probeById, targetProvider],
  );

  const selectedTargetModel = useMemo(
    () => (targetModel ? targetModels.find((entry) => entry.id === targetModel) ?? null : null),
    [targetModel, targetModels],
  );

  const targetSupportedEfforts = useMemo(
    () => selectedTargetModel?.supportedReasoningEfforts ?? [],
    [selectedTargetModel],
  );

  const targetModelOptions = useMemo<readonly FridaySelectOption[]>(
    () => [
      { value: '', label: '默认（跟随引擎）' },
      ...targetModels.map((entry) => ({
        value: entry.id,
        label: entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id,
      })),
    ],
    [targetModels],
  );

  const targetEffortOptions = useMemo<readonly FridaySelectOption[]>(() => {
    const defaultLabel = selectedTargetModel?.defaultReasoningEffort
      ? `默认（${formatReasoningEffortLabel(selectedTargetModel.defaultReasoningEffort)}）`
      : '默认（跟随模型）';
    return [
      { value: '', label: defaultLabel },
      ...targetSupportedEfforts.map((effort) => ({
        value: effort,
        label: formatReasoningEffortLabel(effort),
      })),
    ];
  }, [selectedTargetModel, targetSupportedEfforts]);

  const handleSelectTargetModel = (nextModel: string) => {
    setTargetModel(nextModel);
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

  const executeSwitch = async (forceInterrupt: boolean) => {
    if (!targetProvider || submitting || nodeOffline) return;
    setSubmitting(true);
    setErrorMessage(null);
    if (forceInterrupt) {
      setBusyConfirmMessage(null);
    }

    const effectiveWake = generateHandoff ? wakeForHandoff : false;
    const effectiveModel =
      targetModel && targetModels.some((entry) => entry.id === targetModel) ? targetModel : '';
    const effectiveEffort =
      effectiveModel && targetReasoningEffort && targetSupportedEfforts.includes(targetReasoningEffort)
        ? targetReasoningEffort
        : '';
    const payload: SwitchAgentProviderInput = {
      targetProvider,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      generateHandoff,
      wakeForHandoff: effectiveWake,
      ...(forceInterrupt ? { forceInterrupt: true } : {}),
    };

    try {
      const result = agentsCtx
        ? await agentsCtx.switchAgentProvider(agent.id, payload, targetNode)
        : await submitSwitchAgentProvider(agent.id, payload, targetNode, selfPeerId);
      onSwitched?.(result);
      onClose();
    } catch (err) {
      if (!forceInterrupt && isAgentBusyConfirmError(err)) {
        setBusyConfirmMessage(
          err.message || '该成员当前正在执行任务，强制切换将立即中断正在运行的 CLI 进程。',
        );
      } else {
        setBusyConfirmMessage(null);
        setErrorMessage(getSwitchErrorMessage(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  const currentLabel = getProviderDisplayLabel(currentProvider);
  const targetLabel = targetProvider ? getProviderDisplayLabel(targetProvider) : null;
  const effectiveWake = generateHandoff && wakeForHandoff;
  const handoffSummaryText = !generateHandoff
    ? '仅归档旧会话并保等级，不生成交接单（省额度）'
    : effectiveWake
      ? '归档并生成交接单，静默整理记忆（消耗 1 次唤醒）'
      : '归档并生成交接单，不额外唤醒（省额度，开工自动读）';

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
        aria-label={`切换底层引擎：${agent.name}`}
        data-testid="agent-switch-provider-modal"
        className="friday-gba-modal friday-gba-step-enter flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-sidebar)] text-foreground shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">切换底层引擎</h2>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="max-w-[160px] truncate font-medium text-foreground">{agent.name}</span>
              <span aria-hidden="true">·</span>
              <span>当前</span>
              <span
                data-testid="switch-provider-current-badge"
                className="inline-flex items-center gap-1 font-medium text-foreground"
              >
                <LLMProviderLogo provider={currentProvider} className="h-3 w-3 shrink-0" />
                <span>{currentLabel}</span>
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
        <div className="flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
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

          {/* Available engines list */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">选择目标引擎</span>
              <button
                type="button"
                data-testid="switch-provider-refresh-btn"
                title="重新检测"
                aria-label="重新检测"
                disabled={loadingProbes || submitting || nodeOffline}
                onClick={() => void loadAvailableProviders(true)}
                className="friday-gba-btn-secondary inline-flex h-6 w-6 items-center justify-center bg-[var(--surface-bubble)] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-45"
              >
                <RefreshCw className={`h-3 w-3 ${loadingProbes ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {nodeOffline ? null : loadingProbes && probes.length === 0 ? (
              <div
                data-testid="switch-provider-loading"
                className="friday-gba-card bg-[var(--surface-bubble)] px-3 py-4 text-center text-xs text-muted-foreground"
              >
                正在检测已安装引擎…
              </div>
            ) : probeError ? (
              <div
                data-testid="switch-provider-probe-error"
                className="friday-gba-card bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
              >
                {probeError}
              </div>
            ) : installedTargets.length === 0 ? (
              <div
                data-testid="switch-provider-empty"
                className="friday-gba-card bg-[var(--surface-bubble)] px-3 py-3 text-center text-xs text-muted-foreground"
              >
                暂无其他可用 CLI 引擎
              </div>
            ) : (
              <div
                className={installedTargets.length === 1 ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-2 gap-2'}
                data-testid="switch-provider-installed-list"
              >
                {installedTargets.map(({ provider: providerId, probe }) => {
                  const meta = LLM_PROVIDER_DISPLAY_META[providerId];
                  const selected = targetProvider === providerId;
                  return (
                    <button
                      key={providerId}
                      type="button"
                      data-testid={`switch-provider-option-${providerId}`}
                      aria-pressed={selected}
                      disabled={submitting || nodeOffline}
                      onClick={() => {
                        if (providerId !== targetProvider) {
                          setTargetProvider(providerId);
                          setTargetModel('');
                          setTargetReasoningEffort('');
                        }
                        setBusyConfirmMessage(null);
                        setErrorMessage(null);
                      }}
                      className={`friday-gba-card flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                        selected
                          ? 'bg-[var(--gba-cta)] text-foreground shadow-[inset_0_0_0_1.5px_var(--gba-border-focus)]'
                          : 'bg-[var(--surface-bubble)] text-foreground hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <LLMProviderLogo provider={providerId} className="h-4 w-4 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium">{meta.label}</div>
                        {probe.version && (
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {probe.version}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {!nodeOffline && targetProvider && targetModels.length > 0 && (
              <div
                data-testid="switch-provider-model-section"
                className={
                  selectedTargetModel && targetSupportedEfforts.length > 0
                    ? 'grid grid-cols-1 gap-2.5 pt-0.5 sm:grid-cols-2'
                    : 'grid grid-cols-1 gap-2.5 pt-0.5'
                }
              >
                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-muted-foreground">目标模型</span>
                  <FridaySelect
                    ariaLabel="选择目标模型"
                    data-testid="switch-provider-model-select"
                    size="sm"
                    disabled={submitting}
                    value={selectedTargetModel ? targetModel : ''}
                    options={targetModelOptions}
                    onChange={handleSelectTargetModel}
                    className="w-full"
                  />
                </div>
                {selectedTargetModel && targetSupportedEfforts.length > 0 && (
                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-muted-foreground">推理强度</span>
                    <FridaySelect
                      ariaLabel="选择目标推理强度"
                      data-testid="switch-provider-reasoning-select"
                      size="sm"
                      disabled={submitting}
                      value={targetSupportedEfforts.includes(targetReasoningEffort) ? targetReasoningEffort : ''}
                      options={targetEffortOptions}
                      onChange={setTargetReasoningEffort}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Collapsible handoff strategy summary & unavailable engines links */}
          <div className="space-y-2 border-t border-[var(--surface-hairline)] pt-2.5">
            <div data-testid="switch-provider-handoff-group" className="space-y-2">
              <button
                type="button"
                data-testid="switch-provider-handoff-toggle"
                aria-expanded={handoffExpanded}
                onClick={() => setHandoffExpanded((prev) => !prev)}
                className="flex w-full items-start gap-1.5 text-left text-[11px] leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
              >
                {handoffExpanded ? (
                  <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span data-testid="switch-provider-handoff-summary" className="min-w-0 flex-1">
                  <span className="font-medium text-foreground/90">交接策略：</span>
                  {handoffSummaryText}
                </span>
                <span className="shrink-0 text-[10px] font-medium text-primary">
                  {handoffExpanded ? '收起' : '调整'}
                </span>
              </button>

              {handoffExpanded && (
                <div
                  data-testid="switch-provider-handoff-panel"
                  className="friday-gba-card space-y-2.5 bg-[var(--surface-bubble)] p-3"
                >
                  <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                    <input
                      type="checkbox"
                      data-testid="switch-provider-handoff-checkbox"
                      checked={generateHandoff}
                      disabled={submitting || nodeOffline}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setGenerateHandoff(checked);
                        if (!checked) {
                          setWakeForHandoff(false);
                        }
                      }}
                      className="mt-0.5 h-3.5 w-3.5 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">自动提取交接摘录</span>
                      <span className="mt-0.5 block text-[10px] leading-relaxed text-muted-foreground">
                        归档旧会话并生成交接单，等级完整保留
                      </span>
                    </span>
                  </label>

                  <label
                    className={`flex items-start gap-2 text-xs ${
                      generateHandoff && !nodeOffline
                        ? 'cursor-pointer text-foreground'
                        : 'cursor-not-allowed text-muted-foreground opacity-60'
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid="switch-provider-wake-checkbox"
                      checked={generateHandoff && wakeForHandoff}
                      disabled={submitting || nodeOffline || !generateHandoff}
                      onChange={(event) => setWakeForHandoff(event.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">静默唤醒新引擎整理记忆</span>
                      <span className="mt-0.5 block text-[10px] leading-relaxed text-muted-foreground">
                        勾选会消耗 1 次唤醒额度；不勾则省额度，下次开工自动读取
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </div>

            {/* Minimal single-line collapsible link for uninstalled/unsupported engines */}
            {!nodeOffline && unavailableTargets.length > 0 && (
              <div data-testid="switch-provider-unavailable-group" className="space-y-1.5">
                <button
                  type="button"
                  data-testid="switch-provider-unavailable-toggle"
                  aria-expanded={unavailableExpanded}
                  onClick={() => setUnavailableExpanded((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  {unavailableExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>未安装或不可用引擎（{unavailableTargets.length}）</span>
                </button>

                {unavailableExpanded && (
                  <div className="flex flex-wrap gap-1.5 pl-4">
                    {unavailableTargets.map(({ provider: providerId, probe }) => {
                      const meta = LLM_PROVIDER_DISPLAY_META[providerId];
                      const reasonLabel = probe && probe.installed && !probe.supportsManagedAgent
                        ? '暂不支持托管'
                        : '未安装';
                      const tooltip = probe?.diagnostics || `${meta.label}：${reasonLabel}`;
                      return (
                        <span
                          key={providerId}
                          data-testid={`switch-provider-unavailable-${providerId}`}
                          title={tooltip}
                          className="inline-flex cursor-not-allowed items-center gap-1 bg-[var(--surface-bubble)] px-2 py-0.5 text-[10px] text-muted-foreground/80 opacity-75 [clip-path:var(--gba-cut-sm)]"
                        >
                          <LLMProviderLogo provider={providerId} className="h-3 w-3 shrink-0 grayscale" />
                          <span>{meta.label}</span>
                          <span className="text-[9px] text-muted-foreground/70">· {reasonLabel}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Busy 409 secondary confirmation warning */}
          {busyConfirmMessage && (
            <div
              role="alert"
              data-testid="switch-provider-busy-confirm"
              className="friday-gba-card space-y-2.5 bg-destructive/10 p-3.5 text-xs text-destructive"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1 text-[11px] leading-relaxed">
                  {busyConfirmMessage}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="switch-provider-busy-cancel"
                  disabled={submitting}
                  onClick={() => setBusyConfirmMessage(null)}
                  className="friday-gba-btn-secondary px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="switch-provider-force-confirm"
                  disabled={submitting || nodeOffline}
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

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <button
            type="button"
            data-testid="switch-provider-cancel"
            disabled={submitting}
            onClick={onClose}
            className="friday-gba-btn-secondary h-8 px-3.5 text-xs font-medium disabled:opacity-45"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="switch-provider-submit"
            disabled={submitting || nodeOffline || !targetProvider || Boolean(busyConfirmMessage)}
            onClick={() => void executeSwitch(false)}
            className="friday-gba-btn-primary h-8 px-4 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting ? '切换中…' : targetLabel ? `切换至 ${targetLabel}` : '确认切换'}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
