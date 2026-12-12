import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, RefreshCw, WifiOff } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AgentProviderSwitchError,
  isAgentBusyConfirmError,
  normalizeProviderProbeList,
  type AgentRecord,
  type ProviderInstallProbe,
  type SupportedAgentProvider,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
} from '@/modules/agents/types';
import { submitSwitchAgentProvider } from '@/modules/agents/utils/switchProviderApi';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  getProviderBadgeClass,
  getProviderDisplayLabel,
  LLM_PROVIDER_DISPLAY_META,
  LLMProviderLogo,
  MANAGED_AGENT_PROVIDER_ORDER,
  PixelCloseIcon,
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

  const [probes, setProbes] = useState<ProviderInstallProbe[]>([]);
  const [loadingProbes, setLoadingProbes] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [targetProvider, setTargetProvider] = useState<SupportedAgentProvider | null>(null);
  const [unavailableExpanded, setUnavailableExpanded] = useState(false);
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
        setTargetProvider((prev) => {
          if (prev && usableTargets.some((entry) => entry.provider === prev)) {
            return prev;
          }
          return usableTargets[0]?.provider ?? null;
        });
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
    setTargetProvider(null);
    void loadAvailableProviders(false);
  }, [loadAvailableProviders, open]);

  // Close on Escape when not submitting.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || submitting) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, open, submitting]);

  const probeById = useMemo(() => {
    const map = new Map<SupportedAgentProvider, ProviderInstallProbe>();
    for (const entry of probes) {
      map.set(entry.provider, entry);
    }
    return map;
  }, [probes]);

  const { installedTargets, unavailableTargets } = useMemo(() => {
    const installed: Array<{ provider: SupportedAgentProvider; probe: ProviderInstallProbe }> = [];
    const unavailable: Array<{ provider: SupportedAgentProvider; probe: ProviderInstallProbe | null }> = [];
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

  const executeSwitch = async (forceInterrupt: boolean) => {
    if (!targetProvider || submitting || nodeOffline) return;
    setSubmitting(true);
    setErrorMessage(null);
    if (forceInterrupt) {
      setBusyConfirmMessage(null);
    }

    const effectiveWake = generateHandoff ? wakeForHandoff : false;
    const payload: SwitchAgentProviderInput = {
      targetProvider,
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

  const modalContent = (
    <div
      data-escape-layer
      data-testid="agent-switch-provider-backdrop"
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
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
        className="flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-border bg-background/40 px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">切换底层引擎</h2>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="max-w-[140px] truncate font-medium text-foreground">{agent.name}</span>
              <span
                data-testid="switch-provider-current-badge"
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${getProviderBadgeClass(currentProvider)}`}
              >
                <LLMProviderLogo provider={currentProvider} className="h-3 w-3 shrink-0" />
                <span>{currentLabel}</span>
              </span>
              {targetProvider && (
                <>
                  <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground/70" />
                  <span
                    data-testid="switch-provider-target-badge"
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${getProviderBadgeClass(targetProvider)}`}
                  >
                    <LLMProviderLogo provider={targetProvider} className="h-3 w-3 shrink-0" />
                    <span>{targetLabel}</span>
                  </span>
                </>
              )}
            </div>
          </div>

          <button
            type="button"
            data-testid="switch-provider-close"
            aria-label="关闭切换引擎弹窗"
            disabled={submitting}
            onClick={onClose}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-45"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
          {nodeOffline && (
            <div
              role="alert"
              data-testid="switch-provider-node-offline"
              className="flex items-center gap-2 rounded-lg border border-amber-500/45 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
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
                disabled={loadingProbes || submitting || nodeOffline}
                onClick={() => void loadAvailableProviders(true)}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-45"
              >
                <RefreshCw className={`h-2.5 w-2.5 ${loadingProbes ? 'animate-spin' : ''}`} />
                <span>重新检测</span>
              </button>
            </div>

            {loadingProbes && probes.length === 0 ? (
              <div
                data-testid="switch-provider-loading"
                className="rounded-lg border border-dashed border-border/70 bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground"
              >
                正在检测节点已安装的 CLI 引擎…
              </div>
            ) : probeError ? (
              <div
                data-testid="switch-provider-probe-error"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
              >
                {probeError}
              </div>
            ) : installedTargets.length === 0 ? (
              <div
                data-testid="switch-provider-empty"
                className="rounded-lg border border-dashed border-border/70 bg-muted/30 px-3 py-3 text-center text-xs text-muted-foreground"
              >
                {nodeOffline
                  ? '所属节点离线，无法读取可用引擎列表。'
                  : '该节点暂未检测到其他已安装且可托管的 CLI 引擎。'}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2" data-testid="switch-provider-installed-list">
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
                        setTargetProvider(providerId);
                        setBusyConfirmMessage(null);
                        setErrorMessage(null);
                      }}
                      className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                        selected
                          ? 'border-primary bg-primary/12 text-foreground shadow-xs'
                          : 'border-border/75 bg-background text-foreground hover:border-primary/45 hover:bg-accent/40'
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

            {/* Collapsed uninstalled/unsupported engines */}
            {!nodeOffline && unavailableTargets.length > 0 && (
              <div
                data-testid="switch-provider-unavailable-group"
                className="rounded-lg border border-border/60 bg-muted/25 px-2.5 py-1.5"
              >
                <button
                  type="button"
                  data-testid="switch-provider-unavailable-toggle"
                  onClick={() => setUnavailableExpanded((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  <span className="flex items-center gap-1">
                    {unavailableExpanded ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    <span>未安装或不可用引擎（{unavailableTargets.length}）</span>
                  </span>
                </button>

                {unavailableExpanded && (
                  <div className="mt-2 flex flex-wrap gap-1.5 pb-0.5">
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
                          className="inline-flex cursor-not-allowed items-center gap-1 rounded border border-border/60 bg-background/60 px-2 py-0.5 text-[10px] text-muted-foreground/75 opacity-70"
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

          {/* Handoff & Wake options */}
          <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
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
                className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span className="min-w-0 flex-1">
                <span className="block font-medium">自动提取上任会话交接摘录</span>
                <span className="mt-0.5 block text-[10px] leading-relaxed text-muted-foreground">
                  切换前自动归档当前会话，提取近期对话摘录并写入工作区交接单，经验值与伙伴等级 100% 保留。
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
                className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span className="min-w-0 flex-1">
                <span className="block font-medium">立即静默唤醒新引擎整理记忆</span>
                <span className="mt-0.5 block text-[10px] leading-relaxed text-muted-foreground">
                  {generateHandoff
                    ? '不勾则省额度，下次开工时自动读取交接单。'
                    : '需先勾选「自动提取上任会话交接摘录」后才可静默唤醒整理记忆。'}
                </span>
              </span>
            </label>
          </div>

          {/* Busy 409 secondary confirmation warning */}
          {busyConfirmMessage && (
            <div
              role="alert"
              data-testid="switch-provider-busy-confirm"
              className="space-y-2.5 rounded-lg border border-destructive/55 bg-destructive/10 p-3 text-xs text-destructive"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="font-semibold">成员正在执行任务，需要二次确认</div>
                  <div className="text-[11px] leading-relaxed text-destructive/90">
                    {busyConfirmMessage}
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="switch-provider-busy-cancel"
                  disabled={submitting}
                  onClick={() => setBusyConfirmMessage(null)}
                  className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-45"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="switch-provider-force-confirm"
                  disabled={submitting || nodeOffline}
                  onClick={() => void executeSwitch(true)}
                  className="rounded-md bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
                >
                  {submitting ? '正在强制切换…' : '确认强制中断并切换'}
                </button>
              </div>
            </div>
          )}

          {/* Regular error */}
          {errorMessage && (
            <div
              role="alert"
              data-testid="switch-provider-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errorMessage}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-background/40 px-4 py-3">
          <button
            type="button"
            data-testid="switch-provider-cancel"
            disabled={submitting}
            onClick={onClose}
            className="h-8 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-45"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="switch-provider-submit"
            disabled={submitting || nodeOffline || !targetProvider || Boolean(busyConfirmMessage)}
            onClick={() => void executeSwitch(false)}
            className="h-8 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting ? '切换中…' : targetLabel ? `切换至 ${targetLabel}` : '确认切换'}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
