import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react';

import { isCoordinatorAgent, useAgentsOptional } from '@/modules/agents';
import { PokemonAvatar } from '@/modules/group-chat';
import { useImBridgeOptional } from '@/modules/im-bridge';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import { api, ApiRequestError, readApiErrorMessage, readApiJson } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeConnectionState,
  FeishuBridgeMode,
  FeishuBridgeStatusResponse,
  FeishuBridgeTestPayload,
  FeishuBridgeTestResponse,
  WorkbenchNodeInfo,
} from '@/shared/types';
import { PixelBusyMatrix } from '@/shared/ui';

type NodeReachability = 'local' | 'direct-online' | 'offline' | 'indirect';

type ManagedNodeEntry = {
  nodeKey: string;
  requestNodeId: string | undefined;
  displayName: string;
  platform?: string;
  reachability: NodeReachability;
  fallbackCoordinatorName: string;
  fallbackCoordinatorAvatarId: number | null;
};

function resolveStatusIndicator(
  enabled: boolean,
  runtime: FeishuBridgeStatusResponse['runtime'] | null | undefined,
  botNameFallback?: string | null,
): { label: string; dotClass: string; textClass: string } {
  const state = runtime?.status ?? runtime?.state;
  const connected = runtime?.connected;
  const botName = runtime?.botName || botNameFallback;

  if (!enabled || state === 'disabled') {
    return {
      label: '未开启',
      dotClass: 'bg-muted-foreground/50',
      textClass: 'text-muted-foreground',
    };
  }
  if (state === 'connected' || connected) {
    return {
      label: botName ? `已连接 · ${botName}` : '已连接',
      dotClass: 'bg-emerald-500',
      textClass: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  if (state === 'reconnecting') {
    return {
      label: '重连中…',
      dotClass: 'bg-amber-500 animate-pulse',
      textClass: 'text-amber-600 dark:text-amber-400',
    };
  }
  if (state === 'connecting') {
    return {
      label: '连接中…',
      dotClass: 'bg-amber-500 animate-pulse',
      textClass: 'text-amber-600 dark:text-amber-400',
    };
  }
  return {
    label: '连接异常',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive',
  };
}

function resolveNodeLabel(node: WorkbenchNodeInfo, fallbackKey: string): string {
  const candidate =
    node.displayName?.trim()
    || node.name?.trim()
    || node.machineName?.trim()
    || node.hostname?.trim()
    || fallbackKey;
  return candidate || '本机';
}

function normalizeRemoteStatus(
  payload: Partial<FeishuBridgeStatusResponse> | null | undefined,
): FeishuBridgeStatusResponse | null {
  if (!payload?.config) return null;
  const fallbackState: FeishuBridgeConnectionState = payload.config.enabled ? 'connecting' : 'disabled';
  const runtime = payload.runtime ?? { status: fallbackState, state: fallbackState };
  const resolvedStatus: FeishuBridgeConnectionState = runtime.status ?? runtime.state ?? fallbackState;
  const resolvedState: FeishuBridgeConnectionState =
    runtime.state ?? (resolvedStatus === 'reconnecting' ? 'connecting' : resolvedStatus);
  return {
    ok: true,
    config: payload.config,
    coordinator: payload.coordinator ?? null,
    runtime: {
      ...runtime,
      status: resolvedStatus,
      state: resolvedState,
    },
  };
}

type FeishuNodeCardProps = {
  entry: ManagedNodeEntry;
  initialLocalStatus: FeishuBridgeStatusResponse | null;
  initialLocalError: string | null;
  refreshTick: number;
  fetchStatus: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
  saveConfig: (patch: FeishuBridgeConfigPatch, nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
  testConn: (payload?: FeishuBridgeTestPayload, nodeId?: string) => Promise<FeishuBridgeTestResponse>;
  resetNodeOwner: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
};

function FeishuNodeCard({
  entry,
  initialLocalStatus,
  initialLocalError,
  refreshTick,
  fetchStatus,
  saveConfig,
  testConn,
  resetNodeOwner,
}: FeishuNodeCardProps) {
  const isConfigurable = entry.reachability === 'local' || entry.reachability === 'direct-online';
  const isLocalCard = entry.reachability === 'local';

  const [nodeStatus, setNodeStatus] = useState<FeishuBridgeStatusResponse | null>(
    isLocalCard ? initialLocalStatus : null,
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<FeishuBridgeMode>('sdk');
  const [appId, setAppId] = useState('');
  const [appSecretDraft, setAppSecretDraft] = useState('');

  const [toggling, setToggling] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resettingOwner, setResettingOwner] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testedBotName, setTestedBotName] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const syncedConfigRef = useRef<FeishuBridgeStatusResponse['config'] | null>(null);

  const syncDraftFromStatus = useCallback(
    (next: FeishuBridgeStatusResponse | null, options?: { clearSecretDraft?: boolean }) => {
      if (!next?.config) return;
      const prev = syncedConfigRef.current;
      setEnabled(Boolean(next.config.enabled));
      if (!prev || prev.mode !== next.config.mode) {
        setMode(next.config.mode === 'lark-cli' ? 'lark-cli' : 'sdk');
      }
      if (!prev || prev.appId !== next.config.appId) {
        setAppId(next.config.appId ?? '');
      }
      if (options?.clearSecretDraft) {
        setAppSecretDraft('');
      }
      syncedConfigRef.current = next.config;
    },
    [],
  );

  useEffect(() => {
    if (!isLocalCard || !initialLocalStatus) return;
    setNodeStatus(initialLocalStatus);
    syncDraftFromStatus(initialLocalStatus);
  }, [initialLocalStatus, isLocalCard, syncDraftFromStatus]);

  useEffect(() => {
    if (!isConfigurable) {
      setLoading(false);
      setLoadError(null);
      return;
    }

    const requestSeq = ++fetchSeqRef.current;
    let cancelled = false;

    const run = async () => {
      setLoading(true);
      setLoadError(null);
      setTestedBotName(null);
      try {
        const fetched = await fetchStatus(entry.requestNodeId);
        if (cancelled || requestSeq !== fetchSeqRef.current) return;
        if (fetched) {
          setNodeStatus(fetched);
          syncDraftFromStatus(fetched);
        }
      } catch (err) {
        if (cancelled || requestSeq !== fetchSeqRef.current) return;
        setLoadError(err instanceof Error ? err.message : '读取节点飞书状态失败');
      } finally {
        if (!cancelled && requestSeq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [entry.requestNodeId, fetchStatus, isConfigurable, refreshTick, syncDraftFromStatus]);

  const config = nodeStatus?.config;
  const runtime = nodeStatus?.runtime;
  const coordinator = nodeStatus?.coordinator;

  const coordinatorName = coordinator?.name?.trim() || entry.fallbackCoordinatorName || '星期五';
  const coordinatorAvatarId = coordinator?.avatarPokemonId ?? entry.fallbackCoordinatorAvatarId;
  const ownerOpenId = config?.ownerOpenId?.trim() || '';
  const ownerName =
    config?.ownerName?.trim()
    || runtime?.ownerName?.trim()
    || '';
  const bindingPeerLabel = ownerName || '你';
  const platformBadge = formatPlatformBadge(entry.platform, entry.reachability !== 'local');

  const statusIndicator = resolveStatusIndicator(enabled, runtime, testedBotName);
  const isMutating = toggling || submitting || resettingOwner;

  const handleSelectMode = (nextMode: FeishuBridgeMode) => {
    setMode(nextMode);
    setTestedBotName(null);
    setActionError(null);
  };

  const handleToggleEnabled = async () => {
    if (!isConfigurable || isMutating) return;
    fetchSeqRef.current += 1;
    const nextEnabled = !enabled;
    setEnabled(nextEnabled);
    setToggling(true);
    setLoadError(null);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await saveConfig({ enabled: nextEnabled }, entry.requestNodeId);
      if (updated) {
        setNodeStatus(updated);
        syncDraftFromStatus(updated);
      }
    } catch (err) {
      setEnabled(!nextEnabled);
      setActionError(err instanceof Error ? err.message : '切换飞书开关失败');
    } finally {
      setToggling(false);
    }
  };

  const handleTestAndSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!isConfigurable || isMutating) return;

    const trimmedAppId = appId.trim();
    const trimmedAppSecret = appSecretDraft.trim();
    if (mode === 'sdk' && !trimmedAppId) {
      setActionNotice(null);
      setActionError('请填写飞书自建应用的 App ID');
      return;
    }

    fetchSeqRef.current += 1;
    setSubmitting(true);
    setLoadError(null);
    setActionError(null);
    setActionNotice(null);

    try {
      const testPayload: FeishuBridgeTestPayload =
        mode === 'sdk'
          ? {
              mode,
              appId: trimmedAppId,
              ...(trimmedAppSecret ? { appSecret: trimmedAppSecret } : {}),
            }
          : { mode };

      const testResult = await testConn(testPayload, entry.requestNodeId);
      const testPassed = Boolean(testResult.ok && testResult.reachable !== false);
      if (!testPassed) {
        setActionError(`连接测试失败：${testResult.error || '请检查飞书机器人配置后重试'}`);
        return;
      }

      if (testResult.botName) {
        setTestedBotName(testResult.botName);
      }

      const patch: FeishuBridgeConfigPatch = {
        mode,
        ...(mode === 'sdk' ? { appId: trimmedAppId } : {}),
        ...(mode === 'sdk' && trimmedAppSecret ? { appSecret: trimmedAppSecret } : {}),
        ...(!ownerOpenId && testResult.ownerOpenId ? { ownerOpenId: testResult.ownerOpenId } : {}),
        ...(!ownerOpenId && testResult.ownerName ? { ownerName: testResult.ownerName } : {}),
      };

      const updated = await saveConfig(patch, entry.requestNodeId);
      if (updated) {
        setNodeStatus(updated);
        syncDraftFromStatus(updated, { clearSecretDraft: true });
      } else {
        setAppSecretDraft('');
      }
      const botSuffix = testResult.botName ? ` · ${testResult.botName}` : '';
      setActionNotice(`测试通过并已保存${botSuffix}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '保存飞书配置失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetOwner = async () => {
    if (!isConfigurable || isMutating || !ownerOpenId) return;
    fetchSeqRef.current += 1;
    setResettingOwner(true);
    setLoadError(null);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await resetNodeOwner(entry.requestNodeId);
      if (updated) {
        setNodeStatus(updated);
        syncDraftFromStatus(updated);
      }
      setActionNotice('已重置绑定主人，下次在飞书发私聊将自动重新认主');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '重置绑定主人失败');
    } finally {
      setResettingOwner(false);
    }
  };

  const visibleError =
    actionError
    || loadError
    || (isLocalCard ? initialLocalError : null)
    || (isConfigurable ? runtime?.lastError : null);

  return (
    <section
      data-testid={`im-feishu-node-card-${entry.nodeKey}`}
      data-node-reachability={entry.reachability}
      className="rounded-xl bg-[var(--surface-bubble)] p-4 transition-colors"
    >
      {/* 1. Header: Coordinator Pokémon Avatar + Node Identity + Status + Toggle / Read-only Badge */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <PokemonAvatar
            taskId={COORDINATOR_TASK_ID}
            nodeId={entry.nodeKey}
            avatarPokemonId={coordinatorAvatarId}
            label={coordinatorName}
            size="md"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="truncate text-sm font-semibold text-foreground">
                {entry.displayName}
              </h4>
              <span className="shrink-0 rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none text-muted-foreground">
                {platformBadge}
              </span>
              {entry.reachability === 'local' && (
                <span className="shrink-0 rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  本机
                </span>
              )}
              {entry.reachability === 'direct-online' && (
                <span className="shrink-0 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  直连
                </span>
              )}
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
              {isConfigurable ? (
                <span
                  data-testid={`im-feishu-status-badge-${entry.nodeKey}`}
                  className={`inline-flex items-center gap-1.5 font-medium ${statusIndicator.textClass}`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${statusIndicator.dotClass}`}
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {loading && !nodeStatus ? '读取状态中…' : statusIndicator.label}
                  </span>
                </span>
              ) : (
                <span className="text-muted-foreground">
                  {entry.reachability === 'offline'
                    ? '节点当前离线，仅支持只读查看'
                    : '非直连 2 跳节点，需在「远程机器」直连配对后配置'}
                </span>
              )}
            </div>
          </div>
        </div>

        {isConfigurable ? (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={`开启 ${entry.displayName} 飞书直连`}
            data-testid={`im-feishu-enabled-toggle-${entry.nodeKey}`}
            disabled={isMutating || (loading && !nodeStatus)}
            onClick={() => void handleToggleEnabled()}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 ${
              enabled
                ? 'border-emerald-500 bg-emerald-500'
                : 'border-[var(--surface-hairline)] bg-[var(--surface-active)]'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                enabled ? 'translate-x-5' : 'translate-x-1'
              }`}
            />
          </button>
        ) : (
          <span
            data-testid={`im-feishu-node-readonly-badge-${entry.nodeKey}`}
            className="shrink-0 rounded-md bg-[var(--surface-active)] px-2 py-1 text-[11px] font-medium text-muted-foreground"
          >
            {entry.reachability === 'offline' ? '离线' : '需直连配对后配置'}
          </span>
        )}
      </div>

      {/* 2. Fixed 1v1 Target + Owner Claim State (flat divider, no nested card) */}
      <div className="mt-3 space-y-1.5 border-t border-[var(--surface-hairline)] pt-3 text-xs">
        <div
          data-testid={`im-feishu-binding-target-${entry.nodeKey}`}
          className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
        >
          <span>绑定目标：</span>
          <span className="font-medium text-foreground">
            {bindingPeerLabel} ↔ {coordinatorName} 1v1 私聊
          </span>
        </div>

        {isConfigurable && (
          <div
            data-testid={`im-feishu-owner-status-${entry.nodeKey}`}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            {ownerOpenId ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  <span>
                    已认主：
                    <strong className="font-medium text-foreground">
                      {ownerName || ownerOpenId}
                    </strong>
                  </span>
                </span>
                <button
                  type="button"
                  data-testid={`im-feishu-reset-owner-btn-${entry.nodeKey}`}
                  disabled={isMutating}
                  onClick={() => void handleResetOwner()}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
                >
                  {resettingOwner ? (
                    <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                  ) : (
                    <RotateCcw className="h-3 w-3" />
                  )}
                  <span>{resettingOwner ? '重置中…' : '重置主人'}</span>
                </button>
              </>
            ) : (
              <span className="text-muted-foreground">
                未认主 · 启用后在飞书给机器人发一条私聊自动认主
              </span>
            )}
          </div>
        )}
      </div>

      {/* 3. Direct Credentials Form (only for local & direct-online nodes; flat layout, zero nested cards) */}
      {isConfigurable && (
        <form
          onSubmit={(event) => void handleTestAndSave(event)}
          className="mt-3 space-y-3 border-t border-[var(--surface-hairline)] pt-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">接入方式</span>
            <div className="inline-flex rounded-lg bg-[var(--surface-chat)] p-0.5 text-[11px]">
              <button
                type="button"
                data-testid={`im-feishu-mode-sdk-${entry.nodeKey}`}
                disabled={isMutating}
                onClick={() => handleSelectMode('sdk')}
                className={`rounded-md px-2.5 py-0.5 font-medium transition-colors disabled:opacity-50 ${
                  mode === 'sdk'
                    ? 'bg-[var(--surface-active)] text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                自建飞书应用
              </button>
              <button
                type="button"
                data-testid={`im-feishu-mode-lark-cli-${entry.nodeKey}`}
                disabled={isMutating}
                onClick={() => handleSelectMode('lark-cli')}
                className={`rounded-md px-2.5 py-0.5 font-medium transition-colors disabled:opacity-50 ${
                  mode === 'lark-cli'
                    ? 'bg-[var(--surface-active)] text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                本机 lark-cli
              </button>
            </div>
          </div>

          {mode === 'sdk' ? (
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="space-y-1 text-[11px]">
                <span className="font-medium text-muted-foreground">App ID</span>
                <input
                  type="text"
                  data-testid={`im-feishu-app-id-input-${entry.nodeKey}`}
                  value={appId}
                  onChange={(event) => setAppId(event.target.value)}
                  placeholder="cli_xxxxxxxxxxxxxxxx"
                  className="w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-[11px]">
                <span className="font-medium text-muted-foreground">App Secret</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  data-testid={`im-feishu-app-secret-input-${entry.nodeKey}`}
                  value={appSecretDraft}
                  onChange={(event) => setAppSecretDraft(event.target.value)}
                  placeholder={
                    config?.hasAppSecret
                      ? `已保存（${config.appSecretMasked || '******'}），留空保留`
                      : '输入 App Secret'
                  }
                  className="w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
              </label>
            </div>
          ) : (
            <p
              data-testid={`im-feishu-lark-cli-hint-${entry.nodeKey}`}
              className="text-[11px] text-muted-foreground"
            >
              自动复用该节点已登录的 lark-cli 飞书机器人，无需手动填写 App ID / App Secret。
            </p>
          )}

          {visibleError && (
            <div
              role="alert"
              data-testid={`im-feishu-error-${entry.nodeKey}`}
              className="flex items-start gap-1.5 text-xs text-destructive"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{visibleError}</span>
            </div>
          )}

          {actionNotice && (
            <div
              role="status"
              data-testid={`im-feishu-action-notice-${entry.nodeKey}`}
              className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{actionNotice}</span>
            </div>
          )}

          <div className="flex items-center justify-end">
            <button
              type="submit"
              data-testid={`im-feishu-test-save-btn-${entry.nodeKey}`}
              disabled={isMutating || (loading && !nodeStatus)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? (
                <PixelBusyMatrix className="h-3 w-3 shrink-0" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              <span>{submitting ? '测试并保存中…' : '测试并保存'}</span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Multi-node Settings ("im" tab) for 1v1 Feishu <-> Node Coordinator direct bridges. */
export default function ImBridgeSettingsTab() {
  const imBridge = useImBridgeOptional();
  const imGetNodeStatus = imBridge?.getNodeStatus;
  const imUpdateConfig = imBridge?.updateConfig;
  const imTestConnection = imBridge?.testConnection;
  const imResetOwner = imBridge?.resetOwner;
  const { nodes, mirroredNodes = [], selfPeerId, isLocalNodeId, isNodeOffline, getNodeLabel, getNodePlatform } = useNodes();
  const agentsCtx = useAgentsOptional();
  const agents = useMemo(() => agentsCtx?.agents ?? [], [agentsCtx?.agents]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [guideOpen, setGuideOpen] = useState(false);

  const fetchStatus = useCallback(
    async (nodeId?: string): Promise<FeishuBridgeStatusResponse | null> => {
      if (imGetNodeStatus) {
        return imGetNodeStatus(nodeId);
      }
      const response = nodeId ? await api.im.feishu.getStatus(nodeId) : await api.im.feishu.getStatus();
      const payload = await readApiJson<FeishuBridgeStatusResponse>(response);
      return normalizeRemoteStatus(payload);
    },
    [imGetNodeStatus],
  );

  const saveConfig = useCallback(
    async (patch: FeishuBridgeConfigPatch, nodeId?: string): Promise<FeishuBridgeStatusResponse | null> => {
      if (imUpdateConfig) {
        return imUpdateConfig(patch, nodeId);
      }
      const response = nodeId
        ? await api.im.feishu.updateConfig(patch, nodeId)
        : await api.im.feishu.updateConfig(patch);
      const payload = await readApiJson<FeishuBridgeStatusResponse>(response);
      return normalizeRemoteStatus(payload);
    },
    [imUpdateConfig],
  );

  const testConn = useCallback(
    async (payload?: FeishuBridgeTestPayload, nodeId?: string): Promise<FeishuBridgeTestResponse> => {
      if (imTestConnection) {
        return imTestConnection(payload, nodeId);
      }
      try {
        const response = nodeId
          ? await api.im.feishu.testConnection(payload, nodeId)
          : await api.im.feishu.testConnection(payload);
        const data = await readApiJson<FeishuBridgeTestResponse>(response);
        const ok = Boolean(data?.ok && data?.reachable !== false);
        return { ...data, ok, reachable: ok };
      } catch (err) {
        const message = err instanceof ApiRequestError
          ? (err.message || readApiErrorMessage(err.details) || '连接测试失败')
          : (err instanceof Error && err.message ? err.message : '连接测试失败');
        return { ok: false, reachable: false, error: message };
      }
    },
    [imTestConnection],
  );

  const resetNodeOwner = useCallback(
    async (nodeId?: string): Promise<FeishuBridgeStatusResponse | null> => {
      if (imResetOwner) {
        return imResetOwner(nodeId);
      }
      const response = nodeId ? await api.im.feishu.resetOwner(nodeId) : await api.im.feishu.resetOwner();
      const payload = await readApiJson<FeishuBridgeStatusResponse>(response);
      return normalizeRemoteStatus(payload);
    },
    [imResetOwner],
  );

  const coordinatorByNodeKey = useMemo(() => {
    const map = new Map<string, { name: string; avatarPokemonId: number | null; nodeName?: string }>();
    for (const agent of agents) {
      if (agent.status === 'archived') continue;
      if (!isCoordinatorAgent(agent)) continue;
      const key = normalizePeerId(agent.nodeId, selfPeerId) || 'local';
      if (!map.has(key)) {
        map.set(key, {
          name: agent.name?.trim() || '星期五',
          avatarPokemonId: agent.avatarPokemonId ?? null,
          nodeName: agent.nodeName?.trim() || undefined,
        });
      }
    }
    return map;
  }, [agents, selfPeerId]);

  const managedNodes = useMemo<ManagedNodeEntry[]>(() => {
    const byKey = new Map<string, ManagedNodeEntry>();
    const rawDirectNodes: WorkbenchNodeInfo[] =
      nodes.length > 0
        ? nodes
        : [
            {
              id: selfPeerId || 'local',
              displayName: '本机',
              isLocal: true,
              status: 'online',
            },
          ];

    for (const node of rawDirectNodes) {
      const nodeKey = normalizePeerId(node.id, selfPeerId) || 'local';
      const local = Boolean(node.isLocal || isLocalNodeId(node.id) || isLocalNode(nodeKey, selfPeerId));
      const online = local || (isNodeOnline(node) && !isNodeOffline(node.id));
      const reachability: NodeReachability = local ? 'local' : online ? 'direct-online' : 'offline';
      const fallbackCoord = coordinatorByNodeKey.get(nodeKey);
      byKey.set(nodeKey, {
        nodeKey,
        requestNodeId: local ? undefined : nodeKey,
        displayName: resolveNodeLabel(node, nodeKey),
        platform: node.platform,
        reachability,
        fallbackCoordinatorName: fallbackCoord?.name || '星期五',
        fallbackCoordinatorAvatarId: fallbackCoord?.avatarPokemonId ?? null,
      });
    }

    for (const mirrored of mirroredNodes) {
      const nodeKey = normalizePeerId(mirrored.id, selfPeerId);
      if (!nodeKey || byKey.has(nodeKey)) continue;
      const fallbackCoord = coordinatorByNodeKey.get(nodeKey);
      byKey.set(nodeKey, {
        nodeKey,
        requestNodeId: undefined,
        displayName: resolveNodeLabel(mirrored, nodeKey),
        platform: mirrored.platform,
        reachability: 'indirect',
        fallbackCoordinatorName: fallbackCoord?.name || '星期五',
        fallbackCoordinatorAvatarId: fallbackCoord?.avatarPokemonId ?? null,
      });
    }

    for (const [nodeKey, coord] of coordinatorByNodeKey.entries()) {
      if (!nodeKey || byKey.has(nodeKey)) continue;
      if (isLocalNodeId(nodeKey) || isLocalNode(nodeKey, selfPeerId)) continue;
      const labelFromNodes = getNodeLabel(nodeKey);
      const displayName =
        coord.nodeName
        || (labelFromNodes && labelFromNodes !== nodeKey ? labelFromNodes : nodeKey);
      byKey.set(nodeKey, {
        nodeKey,
        requestNodeId: undefined,
        displayName,
        platform: getNodePlatform(nodeKey),
        reachability: 'indirect',
        fallbackCoordinatorName: coord.name || '星期五',
        fallbackCoordinatorAvatarId: coord.avatarPokemonId ?? null,
      });
    }

    const orderWeight: Record<NodeReachability, number> = {
      local: 0,
      'direct-online': 1,
      offline: 2,
      indirect: 3,
    };

    return Array.from(byKey.values()).sort(
      (a, b) => orderWeight[a.reachability] - orderWeight[b.reachability],
    );
  }, [coordinatorByNodeKey, getNodeLabel, getNodePlatform, isLocalNodeId, isNodeOffline, mirroredNodes, nodes, selfPeerId]);

  return (
    <div className="space-y-4" data-testid="im-bridge-settings-tab">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">飞书 IM · 总控 1v1 直连</h3>
          <button
            type="button"
            data-testid="im-bridge-guide-toggle"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <span>配置说明</span>
            <ChevronDown
              className={`h-3 w-3 transition-transform ${guideOpen ? 'rotate-180' : ''}`}
            />
          </button>
        </div>

        <button
          type="button"
          data-testid="im-feishu-refresh-all-btn"
          onClick={() => setRefreshTick((prev) => prev + 1)}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>刷新状态</span>
        </button>
      </div>

      {guideOpen && (
        <div
          data-testid="im-bridge-guide-panel"
          className="rounded-xl bg-[var(--surface-bubble)] px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
        >
          每台机器独立直连本端总控 1v1 私聊，零群打扰；直连在线节点可在此一屏统一配置，启用后在飞书给机器人发一条私聊即可自动认主。
        </div>
      )}

      <div className="space-y-3">
        {managedNodes.map((entry) => (
          <FeishuNodeCard
            key={entry.nodeKey}
            entry={entry}
            initialLocalStatus={entry.reachability === 'local' ? (imBridge?.status ?? null) : null}
            initialLocalError={entry.reachability === 'local' ? (imBridge?.error ?? null) : null}
            refreshTick={refreshTick}
            fetchStatus={fetchStatus}
            saveConfig={saveConfig}
            testConn={testConn}
            resetNodeOwner={resetNodeOwner}
          />
        ))}
      </div>
    </div>
  );
}
