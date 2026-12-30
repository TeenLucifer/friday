import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, RefreshCw, Wrench } from 'lucide-react';

import type {
  ProviderIntegrationMode,
  ProviderReadinessId,
  ProviderReadinessItem,
  ProviderReadinessRepairResponse,
  ProvidersReadinessResponse as ContractProvidersReadinessResponse,
  ProviderReadinessStatus,
} from '@shared/runtime-ops-contract';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import { normalizePeerId, withNodeApiPrefix } from '@/shared/nodeRouting';
import { Button, LLMProviderLogo } from '@/shared/ui';

export type ReadinessProviderId = ProviderReadinessId;

export type ReadinessItemStatus = ProviderReadinessStatus;

export type ProviderReadinessEntry = ProviderReadinessItem;

export type ProvidersReadinessResponse = ContractProvidersReadinessResponse;

export type ProvidersReadinessRepairResponse = ProviderReadinessRepairResponse;

/** Fetches provider readiness matrix via Contract C (`GET /api/providers/readiness`). */
async function fetchProvidersReadiness(
  nodeId: string,
  selfPeerId?: string | null,
  signal?: AbortSignal,
): Promise<ProvidersReadinessResponse> {
  const url = withNodeApiPrefix('/api/providers/readiness', nodeId, selfPeerId);
  const response = await authenticatedFetch(url, {
    headers: nodeId ? { 'X-Friday-Target-Node': nodeId } : {},
    ...(signal ? { signal } : {}),
  });
  const payload = await readApiJson<ProvidersReadinessResponse>(response);
  if (!payload || payload.ok !== true || !Array.isArray(payload.providers)) {
    throw new Error('引擎就绪检查响应格式异常');
  }
  return payload;
}

/** Triggers idempotent provider readiness repair via Contract C (`POST /api/providers/readiness/repair`). */
async function repairProvidersReadiness(
  nodeId: string,
  provider?: ReadinessProviderId,
  selfPeerId?: string | null,
  signal?: AbortSignal,
): Promise<ProvidersReadinessRepairResponse> {
  const url = withNodeApiPrefix('/api/providers/readiness/repair', nodeId, selfPeerId);
  const response = await authenticatedFetch(url, {
    method: 'POST',
    body: JSON.stringify(provider ? { provider } : {}),
    headers: nodeId ? { 'X-Friday-Target-Node': nodeId } : {},
    ...(signal ? { signal } : {}),
  });
  const payload = await readApiJson<ProvidersReadinessRepairResponse>(response);
  if (
    !payload
    || payload.ok !== true
    || !Array.isArray(payload.repairedProviders)
    || !Array.isArray(payload.errors)
    || !payload.readiness
    || !Array.isArray(payload.readiness.providers)
  ) {
    throw new Error('引擎修复响应格式异常');
  }
  return payload;
}

type OverallReadinessKind = 'ready' | 'partial' | 'missing' | 'not_installed';

function resolveItemIntegrationMode(
  entry: ProviderReadinessEntry,
  responseMode?: ProviderIntegrationMode,
): ProviderIntegrationMode {
  if (entry.mode === 'cli_skill' || entry.mode === 'legacy_mcp') {
    return entry.mode;
  }
  if (responseMode === 'cli_skill' || responseMode === 'legacy_mcp') {
    return responseMode;
  }
  if (entry.cliStatus !== undefined) {
    return 'cli_skill';
  }
  return 'legacy_mcp';
}

function resolveOverallReadiness(
  entry: ProviderReadinessEntry,
  mode: ProviderIntegrationMode,
): OverallReadinessKind {
  if (!entry.installed) {
    return 'not_installed';
  }
  if (mode === 'cli_skill') {
    const cliStatus = entry.cliStatus ?? 'ready';
    if (cliStatus === 'not_installed' && entry.skillStatus === 'not_installed') {
      return 'not_installed';
    }
    if (cliStatus === 'ready' && entry.skillStatus === 'ready') {
      return 'ready';
    }
    if (cliStatus === 'missing' || entry.skillStatus === 'missing') {
      return 'missing';
    }
    return 'partial';
  }
  if (entry.mcpStatus === 'not_installed' && entry.skillStatus === 'not_installed') {
    return 'not_installed';
  }
  if (entry.mcpStatus === 'ready' && entry.skillStatus === 'ready') {
    return 'ready';
  }
  if (entry.mcpStatus === 'missing' || entry.skillStatus === 'missing') {
    return 'missing';
  }
  return 'partial';
}

const STATUS_BADGE_META: Record<
  OverallReadinessKind,
  { capsuleLabel: string; detailLabel: string; capsuleClass: string }
> = {
  ready: {
    capsuleLabel: '就绪',
    detailLabel: '已就绪',
    capsuleClass:
      'border-[color-mix(in_srgb,#10b981_40%,transparent)] bg-[color-mix(in_srgb,#10b981_14%,transparent)] text-emerald-700 dark:text-emerald-400',
  },
  partial: {
    capsuleLabel: '缺项',
    detailLabel: '部分缺失',
    capsuleClass:
      'border-[color-mix(in_srgb,#f59e0b_42%,transparent)] bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] text-amber-700 dark:text-amber-400',
  },
  missing: {
    capsuleLabel: '缺失',
    detailLabel: '缺失',
    capsuleClass:
      'border-[color-mix(in_srgb,#d93848_40%,transparent)] bg-[color-mix(in_srgb,#d93848_14%,transparent)] text-[#C62C3B] dark:text-[#FF7885]',
  },
  not_installed: {
    capsuleLabel: '未安装',
    detailLabel: '未安装',
    capsuleClass:
      'border-[var(--surface-hairline)] bg-[var(--surface-hover)] text-muted-foreground',
  },
};

function formatSubStatusLabel(status: ReadinessItemStatus): string {
  if (status === 'ready') return '就绪';
  if (status === 'partial') return '部分缺失';
  if (status === 'missing') return '缺失';
  return '未安装';
}

function formatProviderShortName(entry: ProviderReadinessEntry): string {
  if (entry.provider === 'claude') return 'Claude';
  if (entry.provider === 'codex') return 'Codex';
  if (entry.provider === 'agy') return 'AGY';
  return entry.displayName;
}

function needsRepair(entry: ProviderReadinessEntry, mode: ProviderIntegrationMode): boolean {
  if (!entry.repairable || !entry.installed) return false;
  if (mode === 'cli_skill') {
    return (entry.cliStatus ?? 'ready') !== 'ready' || entry.skillStatus !== 'ready';
  }
  return entry.mcpStatus !== 'ready' || entry.skillStatus !== 'ready';
}

export type ProviderReadinessCardProps = {
  /** Only fetches when the owning Settings tab is visible. */
  isActive: boolean;
};

/** Rendered inside Settings (`引擎就绪` tab) to display the active node's provider readiness matrix and trigger one-click repair. */
export default function ProviderReadinessCard({ isActive }: ProviderReadinessCardProps) {
  const { activeNodeId, selfPeerId, nodes } = useNodes();
  const targetNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const currentNode = nodes.find((node) => node.id === targetNodeId);
  const nodeName = currentNode?.displayName || '本机';
  const offline = Boolean(currentNode && !isNodeOnline(currentNode));

  const abortRef = useRef<AbortController | null>(null);
  const requestEpochRef = useRef(0);
  const mountedRef = useRef(true);

  // Holds the latest readiness matrix payload scoped by nodeId so machine switches never leak stale entries.
  const [dataRecord, setDataRecord] = useState<{
    nodeId: string;
    payload: ProvidersReadinessResponse;
  } | null>(null);
  // Tracks which node + request epoch currently has an in-flight GET /api/providers/readiness check.
  const [loadingState, setLoadingState] = useState<{
    nodeId: string;
    epoch: number;
  } | null>(null);
  // Tracks which repair target + request epoch is running for the active node (`'all'` or a specific provider id).
  const [repairingState, setRepairingState] = useState<{
    nodeId: string;
    target: 'all' | ReadinessProviderId;
    epoch: number;
  } | null>(null);
  // Stores sanitized network/API failure message scoped to the owning nodeId.
  const [errorRecord, setErrorRecord] = useState<{
    nodeId: string;
    message: string;
  } | null>(null);
  // Stores feedback text after a one-click repair completes scoped to the owning nodeId.
  const [feedbackRecord, setFeedbackRecord] = useState<{
    nodeId: string;
    tone: 'ok' | 'warning';
    text: string;
  } | null>(null);

  const data = !offline && dataRecord?.nodeId === targetNodeId ? dataRecord.payload : null;
  const loading = !offline && loadingState?.nodeId === targetNodeId;
  const repairingTarget = !offline && repairingState?.nodeId === targetNodeId ? repairingState.target : null;
  const error = !offline && errorRecord?.nodeId === targetNodeId ? errorRecord.message : null;
  const repairFeedback = !offline && feedbackRecord?.nodeId === targetNodeId ? feedbackRecord : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const loadReadiness = useCallback(async () => {
    if (!targetNodeId || offline) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqEpoch = ++requestEpochRef.current;
    setLoadingState({ nodeId: targetNodeId, epoch: reqEpoch });
    setErrorRecord((prev) => (prev?.nodeId === targetNodeId ? null : prev));
    try {
      const next = await fetchProvidersReadiness(targetNodeId, selfPeerId, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== requestEpochRef.current) {
        return;
      }
      setDataRecord({ nodeId: targetNodeId, payload: next });
    } catch {
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== requestEpochRef.current) {
        return;
      }
      setErrorRecord({ nodeId: targetNodeId, message: '检测引擎就绪状态失败，请稍后重试' });
    } finally {
      if (mountedRef.current) {
        setLoadingState((prev) => (prev?.epoch === reqEpoch ? null : prev));
      }
    }
  }, [offline, selfPeerId, targetNodeId]);

  // Abort stale requests on machine change and fetch when the tab is active and online.
  useEffect(() => {
    abortRef.current?.abort();
    requestEpochRef.current += 1;
    if (!isActive || !targetNodeId || offline) {
      return undefined;
    }
    const timerId = window.setTimeout(() => {
      void loadReadiness();
    }, 0);
    return () => window.clearTimeout(timerId);
  }, [isActive, loadReadiness, offline, targetNodeId]);

  const handleRepair = useCallback(async (provider?: ReadinessProviderId) => {
    if (!targetNodeId || offline || repairingTarget) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqEpoch = ++requestEpochRef.current;
    setRepairingState({ nodeId: targetNodeId, target: provider ?? 'all', epoch: reqEpoch });
    setErrorRecord((prev) => (prev?.nodeId === targetNodeId ? null : prev));
    setFeedbackRecord((prev) => (prev?.nodeId === targetNodeId ? null : prev));
    try {
      const result = await repairProvidersReadiness(targetNodeId, provider, selfPeerId, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== requestEpochRef.current) {
        return;
      }
      setDataRecord({ nodeId: targetNodeId, payload: result.readiness });
      const labelMap: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'AGY' };
      const repairedText = result.repairedProviders.length > 0
        ? `已修复：${result.repairedProviders.map((id) => labelMap[id] ?? id).join('、')}`
        : '协作环境已是最新，无需修复';
      if (result.errors.length > 0) {
        const errText = result.errors
          .map((item) => `${labelMap[item.provider] ?? item.provider}（${item.message}）`)
          .join('；');
        setFeedbackRecord({
          nodeId: targetNodeId,
          tone: 'warning',
          text: `${repairedText}；部分引擎修复受阻：${errText}`,
        });
      } else {
        setFeedbackRecord({
          nodeId: targetNodeId,
          tone: 'ok',
          text: repairedText,
        });
      }
    } catch {
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== requestEpochRef.current) {
        return;
      }
      setErrorRecord({ nodeId: targetNodeId, message: '一键修复失败，请确认目标节点在线后重试' });
    } finally {
      if (mountedRef.current) {
        setRepairingState((prev) => (prev?.epoch === reqEpoch ? null : prev));
      }
    }
  }, [offline, repairingTarget, selfPeerId, targetNodeId]);

  const providers = data?.providers ?? [];
  const responseMode = data?.integrationMode;
  const effectiveSectionMode: ProviderIntegrationMode =
    responseMode
    ?? (providers.length > 0
      ? resolveItemIntegrationMode(providers[0]!, undefined)
      : 'cli_skill');
  const repairableProviders = providers.filter((entry) =>
    needsRepair(entry, resolveItemIntegrationMode(entry, responseMode)),
  );

  return (
    <div data-testid="provider-readiness-card" className="space-y-4">
      <SettingsSection
        title="引擎协作就绪状态"
        description={
          effectiveSectionMode === 'cli_skill'
            ? `当前节点：${data?.nodeName || nodeName}（只读跟随左上角机台选择）· 检查 Claude / Codex / AGY 协作命令与技能完整性`
            : `当前节点：${data?.nodeName || nodeName}（只读跟随左上角机台选择）· 检查 Claude / Codex / AGY 协作配置与技能完整性`
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2 py-2">
          <div
            data-testid="provider-readiness-matrix"
            className="flex flex-wrap items-center gap-2"
          >
            {providers.map((entry) => {
              const mode = resolveItemIntegrationMode(entry, responseMode);
              const overall = resolveOverallReadiness(entry, mode);
              const meta = STATUS_BADGE_META[overall];
              return (
                <span
                  key={entry.provider}
                  data-testid={`provider-readiness-capsule-${entry.provider}`}
                  data-status={overall}
                  className={`inline-flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium ${meta.capsuleClass}`}
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <LLMProviderLogo provider={entry.provider} className="h-3.5 w-3.5 shrink-0" />
                  <span>{formatProviderShortName(entry)}</span>
                  <span className="font-semibold">{meta.capsuleLabel}</span>
                </span>
              );
            })}
            {!loading && providers.length === 0 && !offline && !error && (
              <span className="text-xs text-muted-foreground">暂无检测结果</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {repairableProviders.length > 0 && (
              <Button
                type="button"
                size="sm"
                data-testid="provider-readiness-repair-all-btn"
                disabled={Boolean(repairingTarget) || loading || offline}
                onClick={() => void handleRepair()}
                className="friday-gba-btn-primary h-7 gap-1 px-2.5 text-xs"
              >
                <Wrench className="h-3.5 w-3.5" />
                {repairingTarget === 'all' ? '修复中…' : `一键修复全部 (${repairableProviders.length})`}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="provider-readiness-refresh-btn"
              disabled={loading || Boolean(repairingTarget) || offline}
              onClick={() => void loadReadiness()}
              aria-label="重新检测引擎就绪状态"
              title="重新检测引擎就绪状态"
              className="friday-gba-btn-secondary h-7 gap-1 bg-[var(--surface-bubble)] px-2.5 text-xs text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              重新检测
            </Button>
          </div>
        </div>

        {offline && (
          <p
            data-testid="provider-readiness-offline"
            className="rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_35%,transparent)] px-3 py-4 text-center text-xs text-muted-foreground"
          >
            当前节点离线，暂无法检测或修复引擎状态
          </p>
        )}

        {error && (
          <div
            role="alert"
            data-testid="provider-readiness-error"
            className="flex items-center gap-2 rounded-sm border border-[color-mix(in_srgb,var(--gba-red)_35%,transparent)] bg-[color-mix(in_srgb,var(--gba-red)_10%,transparent)] px-3 py-2 text-xs text-destructive"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {repairFeedback && (
          <div
            role="status"
            data-testid="provider-readiness-feedback"
            className={`flex items-center gap-2 rounded-sm border px-3 py-2 text-xs ${
              repairFeedback.tone === 'ok'
                ? 'border-[color-mix(in_srgb,#10b981_35%,transparent)] bg-[color-mix(in_srgb,#10b981_10%,transparent)] text-emerald-800 dark:text-emerald-300'
                : 'border-[color-mix(in_srgb,#f59e0b_38%,transparent)] bg-[color-mix(in_srgb,#f59e0b_12%,transparent)] text-amber-800 dark:text-amber-300'
            }`}
          >
            {repairFeedback.tone === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0" />
            )}
            <span>{repairFeedback.text}</span>
          </div>
        )}

        {!offline && loading && providers.length === 0 && (
          <p data-testid="provider-readiness-loading" className="py-5 text-center text-xs text-muted-foreground">
            正在检查本节点三家引擎的协作命令与技能状态…
          </p>
        )}

        {!offline && providers.length > 0 && (
          <SettingsCard divided className="mt-2">
            {providers.map((entry) => {
              const mode = resolveItemIntegrationMode(entry, responseMode);
              const overall = resolveOverallReadiness(entry, mode);
              const meta = STATUS_BADGE_META[overall];
              const canRepair = needsRepair(entry, mode);
              const isRowRepairing = repairingTarget === entry.provider || repairingTarget === 'all';
              const cliStatus = entry.cliStatus ?? (entry.installed ? 'ready' : 'not_installed');

              return (
                <div
                  key={entry.provider}
                  data-testid={`provider-readiness-row-${entry.provider}`}
                  className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <LLMProviderLogo provider={entry.provider} className="h-4 w-4 shrink-0" />
                      <span className="text-sm font-semibold text-foreground">
                        {entry.displayName}
                      </span>
                      <span
                        className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-medium leading-none ${meta.capsuleClass}`}
                      >
                        {meta.detailLabel}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      {mode === 'cli_skill' ? (
                        <>
                          <span data-testid={`provider-readiness-cli-status-${entry.provider}`}>
                            协作命令：<strong className="font-medium text-foreground">{formatSubStatusLabel(cliStatus)}</strong>
                          </span>
                          <span data-testid={`provider-readiness-skill-status-${entry.provider}`}>
                            协作技能：<strong className="font-medium text-foreground">{formatSubStatusLabel(entry.skillStatus)}</strong>
                          </span>
                        </>
                      ) : (
                        <>
                          <span>
                            MCP：<strong className="font-medium text-foreground">{formatSubStatusLabel(entry.mcpStatus)}</strong>
                          </span>
                          <span>
                            Skills：<strong className="font-medium text-foreground">{formatSubStatusLabel(entry.skillStatus)}</strong>
                          </span>
                        </>
                      )}
                    </div>

                    {mode === 'cli_skill' && entry.installed && cliStatus !== 'ready' && (
                      <div
                        data-testid={`provider-readiness-missing-cli-${entry.provider}`}
                        className="flex flex-wrap items-center gap-1 text-[11px]"
                      >
                        <span className="text-muted-foreground">缺失命令：</span>
                        <code className="rounded-sm bg-[color-mix(in_srgb,#d93848_12%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[#C62C3B] dark:text-[#FF7885]">
                          friday
                        </code>
                      </div>
                    )}

                    {mode === 'legacy_mcp' && entry.missingMcps.length > 0 && (
                      <div
                        data-testid={`provider-readiness-missing-mcps-${entry.provider}`}
                        className="flex flex-wrap items-center gap-1 text-[11px]"
                      >
                        <span className="text-muted-foreground">缺失 MCP：</span>
                        {entry.missingMcps.map((name) => (
                          <code
                            key={name}
                            className="rounded-sm bg-[color-mix(in_srgb,#d93848_12%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[#C62C3B] dark:text-[#FF7885]"
                          >
                            {name}
                          </code>
                        ))}
                      </div>
                    )}

                    {entry.missingSkills.length > 0 && (
                      <div
                        data-testid={`provider-readiness-missing-skills-${entry.provider}`}
                        className="flex flex-wrap items-center gap-1 text-[11px]"
                      >
                        <span className="text-muted-foreground">
                          {mode === 'cli_skill' ? '缺失技能：' : '缺失 Skill：'}
                        </span>
                        {entry.missingSkills.map((name) => (
                          <code
                            key={name}
                            className="rounded-sm bg-[color-mix(in_srgb,#f59e0b_14%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-amber-800 dark:text-amber-300"
                          >
                            {name}
                          </code>
                        ))}
                      </div>
                    )}

                    {entry.detail && (
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {entry.detail}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center sm:pt-0.5">
                    {canRepair ? (
                      <button
                        type="button"
                        data-testid={`provider-readiness-repair-${entry.provider}`}
                        disabled={Boolean(repairingTarget) || loading || offline}
                        onClick={() => void handleRepair(entry.provider)}
                        className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Wrench className="h-3 w-3" />
                        {isRowRepairing ? '修复中…' : '一键修复'}
                      </button>
                    ) : overall === 'ready' ? (
                      <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        完整就绪
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {entry.installed ? '暂不支持自动修复' : '请先在本机安装'}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>
    </div>
  );
}
