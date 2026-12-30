import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileJson,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
} from 'lucide-react';

import { isCoordinatorAgent, useAgentsOptional } from '@/modules/agents';
import { PokemonAvatar } from '@/modules/group-chat';
import {
  copyTextToClipboard,
  DEFAULT_FEISHU_SETUP_TEMPLATE,
  downloadSanitizedDiagnosticsJson,
  fetchFeishuDiagnostics,
  fetchFeishuSetupTemplate,
  parseFeishuConflictFromError,
  sendFeishuTestMessage,
  useImBridgeOptional,
  type FeishuAppIdConflict,
  type FeishuBridgeConfigUpdatePatch,
  type FeishuDiagnosticCheckStatus,
  type FeishuDiagnosticsReport,
  type FeishuSetupTemplate,
} from '@/modules/im-bridge';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import { api, ApiRequestError, readApiErrorMessage, readApiJson } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type {
  FeishuBridgeConnectionState,
  FeishuBridgeMode,
  FeishuBridgeStatusResponse,
  FeishuBridgeTestPayload,
  FeishuBridgeTestResponse,
  WorkbenchNodeInfo,
} from '@/shared/types';
import { ImeInput, isImeComposingEvent, PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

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

type PeerAppIdSummary = {
  nodeKey: string;
  displayName: string;
  appId: string;
  enabled: boolean;
  mode: FeishuBridgeMode;
};

type FeishuNodeCardProps = {
  entry: ManagedNodeEntry;
  initialLocalStatus: FeishuBridgeStatusResponse | null;
  initialLocalError: string | null;
  refreshTick: number;
  otherNodeAppIds: readonly PeerAppIdSummary[];
  onReportAppId: (summary: PeerAppIdSummary) => void;
  fetchStatus: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
  saveConfig: (
    patch: FeishuBridgeConfigUpdatePatch,
    nodeId?: string,
  ) => Promise<FeishuBridgeStatusResponse | null>;
  testConn: (payload?: FeishuBridgeTestPayload, nodeId?: string) => Promise<FeishuBridgeTestResponse>;
  resetNodeOwner: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
};

function getDiagnosticStatusBadge(status: FeishuDiagnosticCheckStatus): {
  label: string;
  className: string;
} {
  if (status === 'pass') {
    return {
      label: '通过',
      className:
        'bg-[color-mix(in_srgb,#10b981_16%,transparent)] text-emerald-700 dark:text-emerald-400',
    };
  }
  if (status === 'warn') {
    return {
      label: '提醒',
      className:
        'bg-[color-mix(in_srgb,#f59e0b_18%,transparent)] text-amber-700 dark:text-amber-400',
    };
  }
  return {
    label: '异常',
    className:
      'bg-[color-mix(in_srgb,#d93848_16%,transparent)] text-[#C62C3B] dark:text-[#FF7885]',
  };
}

function FeishuNodeCard({
  entry,
  initialLocalStatus,
  initialLocalError,
  refreshTick,
  otherNodeAppIds,
  onReportAppId,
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
  const [sendingTestMsg, setSendingTestMsg] = useState(false);
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [diagnosticsReport, setDiagnosticsReport] = useState<FeishuDiagnosticsReport | null>(null);
  const [copiedDiagnostics, setCopiedDiagnostics] = useState(false);
  const [serverConflicts, setServerConflicts] = useState<FeishuAppIdConflict[]>([]);
  const [pendingForcePatch, setPendingForcePatch] = useState<FeishuBridgeConfigUpdatePatch | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testedBotName, setTestedBotName] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const diagnosticsSeqRef = useRef(0);
  const syncedConfigRef = useRef<FeishuBridgeStatusResponse['config'] | null>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
        copyFeedbackTimerRef.current = null;
      }
    };
  }, []);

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

  useEffect(() => {
    if (!isConfigurable) return;
    const reportedAppId = mode === 'sdk' ? appId.trim() : '';
    onReportAppId({
      nodeKey: entry.nodeKey,
      displayName: entry.displayName,
      appId: reportedAppId,
      enabled,
      mode,
    });
  }, [appId, enabled, entry.displayName, entry.nodeKey, isConfigurable, mode, onReportAppId]);

  const config = nodeStatus?.config;
  const runtime = nodeStatus?.runtime;
  const coordinator = nodeStatus?.coordinator;

  const coordinatorName = coordinator?.name?.trim() || entry.fallbackCoordinatorName || '星期五';
  const coordinatorAvatarId = coordinator?.avatarPokemonId ?? entry.fallbackCoordinatorAvatarId;
  const ownerOpenId = config?.ownerOpenId?.trim() || '';
  const p2pChatId = config?.p2pChatId?.trim() || '';
  const ownerName =
    config?.ownerName?.trim()
    || runtime?.ownerName?.trim()
    || '';
  const bindingPeerLabel = ownerName || '你';
  const platformBadge = formatPlatformBadge(entry.platform, entry.reachability !== 'local');

  const livePeerConflicts = useMemo<FeishuAppIdConflict[]>(() => {
    const clean = appId.trim().toLowerCase();
    if (!clean || mode !== 'sdk') return [];
    const matches: FeishuAppIdConflict[] = [];
    for (const peer of otherNodeAppIds) {
      if (peer.nodeKey === entry.nodeKey) continue;
      if (peer.appId.trim().toLowerCase() !== clean) continue;
      matches.push({
        scope: 'remote',
        appId: appId.trim(),
        nodeId: peer.nodeKey,
        nodeName: peer.displayName,
        enabled: peer.enabled,
        mode: peer.mode,
        detail: `与节点「${peer.displayName}」使用了相同 App ID（${appId.trim()}），共用会导致飞书长连接互踢或漏消息，请为每台机器创建独立应用`,
      });
    }
    return matches;
  }, [appId, entry.nodeKey, mode, otherNodeAppIds]);

  const visibleConflicts = serverConflicts.length > 0 ? serverConflicts : livePeerConflicts;
  const canSendSelfTestMessage = Boolean(isConfigurable && enabled && ownerOpenId && p2pChatId);

  const statusIndicator = resolveStatusIndicator(enabled, runtime, testedBotName);
  const isMutating = toggling || submitting || resettingOwner || sendingTestMsg;

  const handleSelectMode = (nextMode: FeishuBridgeMode) => {
    setMode(nextMode);
    setTestedBotName(null);
    setServerConflicts([]);
    setPendingForcePatch(null);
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
    setServerConflicts([]);
    setPendingForcePatch(null);
    try {
      const updated = await saveConfig({ enabled: nextEnabled }, entry.requestNodeId);
      if (updated) {
        setNodeStatus(updated);
        syncDraftFromStatus(updated);
      }
    } catch (err) {
      setEnabled(!nextEnabled);
      const conflicts = parseFeishuConflictFromError(err);
      if (conflicts.length > 0) {
        setServerConflicts(conflicts);
        setPendingForcePatch({ enabled: nextEnabled });
      }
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
    setServerConflicts([]);
    setPendingForcePatch(null);

    let candidatePatch: FeishuBridgeConfigUpdatePatch | null = null;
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

      const patch: FeishuBridgeConfigUpdatePatch = {
        mode,
        ...(mode === 'sdk' ? { appId: trimmedAppId } : {}),
        ...(mode === 'sdk' && trimmedAppSecret ? { appSecret: trimmedAppSecret } : {}),
        ...(!ownerOpenId && testResult.ownerOpenId ? { ownerOpenId: testResult.ownerOpenId } : {}),
        ...(!ownerOpenId && testResult.ownerName ? { ownerName: testResult.ownerName } : {}),
      };
      candidatePatch = patch;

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
      const conflicts = parseFeishuConflictFromError(err);
      if (conflicts.length > 0 && candidatePatch) {
        setServerConflicts(conflicts);
        setPendingForcePatch(candidatePatch);
      }
      setActionError(err instanceof Error ? err.message : '保存飞书配置失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleForceSave = async () => {
    if (!isConfigurable || isMutating || !pendingForcePatch) return;
    fetchSeqRef.current += 1;
    setSubmitting(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await saveConfig(
        { ...pendingForcePatch, force: true },
        entry.requestNodeId,
      );
      if (updated) {
        setNodeStatus(updated);
        syncDraftFromStatus(updated, { clearSecretDraft: true });
      }
      setServerConflicts([]);
      setPendingForcePatch(null);
      setActionNotice('已强制保存配置（请尽快为冲突节点更换独立飞书应用）');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '强制保存飞书配置失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendSelfTestMessage = async () => {
    if (!canSendSelfTestMessage || isMutating) return;
    setSendingTestMsg(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await sendFeishuTestMessage(entry.requestNodeId);
      if (!mountedRef.current) return;
      setActionNotice(
        `1v1 自检卡片已发送至私聊（${result.chatIdMasked} · ${result.coordinatorName}）`,
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(err instanceof Error ? err.message : '发送自检消息失败');
    } finally {
      if (mountedRef.current) {
        setSendingTestMsg(false);
      }
    }
  };

  const handleLoadDiagnostics = async () => {
    if (!isConfigurable || loadingDiagnostics) return;
    const reqSeq = ++diagnosticsSeqRef.current;
    setLoadingDiagnostics(true);
    setActionError(null);
    try {
      const report = await fetchFeishuDiagnostics(entry.requestNodeId);
      if (!mountedRef.current || reqSeq !== diagnosticsSeqRef.current) return;
      setDiagnosticsReport(report);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== diagnosticsSeqRef.current) return;
      setActionError(err instanceof Error ? err.message : '获取脱敏诊断报告失败');
    } finally {
      if (mountedRef.current && reqSeq === diagnosticsSeqRef.current) {
        setLoadingDiagnostics(false);
      }
    }
  };

  const handleCopyDiagnostics = async () => {
    if (!diagnosticsReport) return;
    const copied = await copyTextToClipboard(JSON.stringify(diagnosticsReport, null, 2));
    if (!mountedRef.current) return;
    if (copied) {
      setCopiedDiagnostics(true);
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        setCopiedDiagnostics(false);
        copyFeedbackTimerRef.current = null;
      }, 2_000);
    }
  };

  const handleDownloadDiagnostics = () => {
    if (!diagnosticsReport) return;
    const filename = downloadSanitizedDiagnosticsJson(diagnosticsReport, entry.displayName);
    setActionNotice(`已导出脱敏诊断报告：${filename}`);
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
      className="friday-gba-card bg-[var(--surface-bubble)] p-4 transition-colors"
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
              <span className="font-pixel shrink-0 bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] uppercase leading-none text-muted-foreground">
                {platformBadge}
              </span>
              {entry.reachability === 'local' && (
                <span className="shrink-0 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  本机
                </span>
              )}
            </div>

            {isConfigurable && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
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
              </div>
            )}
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
            style={{ clipPath: 'var(--gba-cut-sm)' }}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 ${
              enabled
                ? 'border-primary bg-primary'
                : 'border-[var(--surface-hairline)] bg-[var(--surface-active)]'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-4 w-4 transition-transform duration-150 ${
                enabled ? 'translate-x-[22px] bg-white' : 'translate-x-[3px] bg-foreground/65 dark:bg-foreground/80'
              }`}
            />
          </button>
        ) : (
          <span
            data-testid={`im-feishu-node-readonly-badge-${entry.nodeKey}`}
            className="friday-gba-card shrink-0 bg-[var(--surface-active)] px-2 py-1 text-[11px] font-medium text-muted-foreground"
          >
            {entry.reachability === 'offline' ? '离线' : '需直连配对后配置'}
          </span>
        )}
      </div>

      {/* 2. Fixed 1v1 Target + Owner Claim State (flat divider, no nested card) */}
      <div className="mt-3 space-y-1.5 border-t border-[var(--surface-hairline)] pt-3 text-xs">
        {(ownerOpenId || !isConfigurable) && (
          <div
            data-testid={`im-feishu-binding-target-${entry.nodeKey}`}
            className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
          >
            <span>绑定目标：</span>
            <span className="font-medium text-foreground">
              {bindingPeerLabel} ↔ {coordinatorName} 1v1 私聊
            </span>
          </div>
        )}

        {isConfigurable && (
          <div
            data-testid={`im-feishu-owner-status-${entry.nodeKey}`}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            {ownerOpenId ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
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
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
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
            <div className="friday-gba-card inline-flex bg-[var(--surface-chat)] p-0.5 text-[11px]">
              <button
                type="button"
                data-testid={`im-feishu-mode-sdk-${entry.nodeKey}`}
                disabled={isMutating}
                onClick={() => handleSelectMode('sdk')}
                className={`px-2.5 py-0.5 font-medium transition-colors disabled:opacity-50 ${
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
                className={`px-2.5 py-0.5 font-medium transition-colors disabled:opacity-50 ${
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
                <ImeInput
                  type="text"
                  data-testid={`im-feishu-app-id-input-${entry.nodeKey}`}
                  value={appId}
                  onChange={(event) => {
                    setAppId(event.target.value);
                    setServerConflicts([]);
                    setPendingForcePatch(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && isImeComposingEvent(event)) {
                      event.preventDefault();
                    }
                  }}
                  placeholder="cli_xxxxxxxxxxxxxxxx"
                  className="friday-gba-input w-full border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-[11px]">
                <span className="font-medium text-muted-foreground">App Secret</span>
                <ImeInput
                  type="password"
                  autoComplete="new-password"
                  data-testid={`im-feishu-app-secret-input-${entry.nodeKey}`}
                  value={appSecretDraft}
                  onChange={(event) => {
                    setAppSecretDraft(event.target.value);
                    setPendingForcePatch(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && isImeComposingEvent(event)) {
                      event.preventDefault();
                    }
                  }}
                  placeholder={
                    config?.hasAppSecret
                      ? `${config.appSecretMasked || '******'} · 留空保留`
                      : 'App Secret'
                  }
                  className="friday-gba-input w-full border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
              </label>
            </div>
          ) : (
            <p
              data-testid={`im-feishu-lark-cli-hint-${entry.nodeKey}`}
              className="text-[11px] text-muted-foreground"
            >
              自动复用本机已登录的 lark-cli 机器人
            </p>
          )}

          {visibleConflicts.length > 0 && (
            <div
              role="alert"
              data-testid={`im-feishu-conflict-banner-${entry.nodeKey}`}
              className="space-y-1.5 border border-[color-mix(in_srgb,#f59e0b_45%,transparent)] bg-[color-mix(in_srgb,#f59e0b_14%,transparent)] px-3 py-2 text-xs text-amber-800 [clip-path:var(--gba-cut-sm)] dark:text-amber-300"
            >
              <div className="flex items-start gap-1.5 font-medium">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>同 App ID 重复绑定告警</span>
              </div>
              <ul className="space-y-0.5 pl-5 text-[11px] leading-relaxed">
                {visibleConflicts.map((conflict) => (
                  <li key={`${conflict.scope}-${conflict.nodeId}-${conflict.mode}`}>
                    {conflict.detail}
                  </li>
                ))}
              </ul>
              {pendingForcePatch && (
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    data-testid={`im-feishu-force-save-btn-${entry.nodeKey}`}
                    disabled={isMutating}
                    onClick={() => void handleForceSave()}
                    className="friday-gba-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-amber-900 disabled:opacity-50 dark:text-amber-200"
                  >
                    <span>仍要强制保存</span>
                  </button>
                </div>
              )}
            </div>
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
              <span>{actionNotice}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid={`im-feishu-test-message-btn-${entry.nodeKey}`}
                disabled={!canSendSelfTestMessage || isMutating}
                title={
                  canSendSelfTestMessage
                    ? '向已绑定老板 1v1 私聊发送轻量自检卡片'
                    : '请先开启开关并在飞书发一条私聊完成 1v1 认主'
                }
                onClick={() => void handleSendSelfTestMessage()}
                className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px] font-medium text-foreground disabled:cursor-not-allowed disabled:opacity-45"
              >
                {sendingTestMsg ? (
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                ) : (
                  <Send className="h-3 w-3 shrink-0" />
                )}
                <span>{sendingTestMsg ? '发送中…' : '发送自检消息'}</span>
              </button>

              <button
                type="button"
                data-testid={`im-feishu-diagnostics-btn-${entry.nodeKey}`}
                disabled={loadingDiagnostics || (loading && !nodeStatus)}
                title="生成并导出严格脱敏的飞书 1v1 诊断报告（不含任何 App Secret/Token）"
                onClick={() => void handleLoadDiagnostics()}
                className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px] font-medium text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
              >
                {loadingDiagnostics ? (
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                ) : (
                  <FileJson className="h-3 w-3 shrink-0" />
                )}
                <span>{loadingDiagnostics ? '采集中…' : '脱敏诊断'}</span>
              </button>
            </div>

            <button
              type="submit"
              data-testid={`im-feishu-test-save-btn-${entry.nodeKey}`}
              disabled={isMutating || (loading && !nodeStatus)}
              className="friday-gba-btn-primary inline-flex items-center gap-1.5 bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting && <PixelBusyMatrix className="h-3 w-3 shrink-0" />}
              <span>{submitting ? '测试并保存中…' : '测试并保存'}</span>
            </button>
          </div>

          {diagnosticsReport && (
            <div
              data-testid={`im-feishu-diagnostics-panel-${entry.nodeKey}`}
              className="space-y-2 border border-[var(--surface-hairline)] bg-[var(--surface-chat)] p-3 text-xs [clip-path:var(--gba-cut-sm)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span>脱敏诊断报告</span>
                  <span className="bg-[color-mix(in_srgb,#10b981_14%,transparent)] px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-400">
                    不含明文密钥 / Token
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid={`im-feishu-diagnostics-copy-btn-${entry.nodeKey}`}
                    onClick={() => void handleCopyDiagnostics()}
                    className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11px] font-medium text-foreground"
                  >
                    {copiedDiagnostics ? (
                      <Check className="h-3 w-3 text-emerald-600" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedDiagnostics ? '已复制 JSON' : '复制脱敏 JSON'}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`im-feishu-diagnostics-download-btn-${entry.nodeKey}`}
                    onClick={handleDownloadDiagnostics}
                    className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11px] font-medium text-foreground"
                  >
                    <Download className="h-3 w-3" />
                    <span>下载 JSON</span>
                  </button>
                  <button
                    type="button"
                    aria-label="关闭诊断报告"
                    onClick={() => setDiagnosticsReport(null)}
                    className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <PixelCloseIcon className="h-3 w-3" />
                  </button>
                </div>
              </div>

              <div className="grid gap-1.5 sm:grid-cols-2">
                {diagnosticsReport.checks.map((check) => {
                  const badge = getDiagnosticStatusBadge(check.status);
                  return (
                    <div
                      key={check.id}
                      data-testid={`im-feishu-diagnostic-check-${check.id}-${entry.nodeKey}`}
                      className="flex items-start justify-between gap-2 border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-2 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-foreground">{check.label}</div>
                        <div className="mt-0.5 break-words text-[10.5px] text-muted-foreground">
                          {check.detail}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 px-1.5 py-0.5 text-[10px] font-medium leading-none ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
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
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardLoading, setWizardLoading] = useState(false);
  const [setupTemplate, setSetupTemplate] = useState<FeishuSetupTemplate>(DEFAULT_FEISHU_SETUP_TEMPLATE);
  const [copiedPermissions, setCopiedPermissions] = useState(false);
  const [reportedAppIds, setReportedAppIds] = useState<Record<string, PeerAppIdSummary>>({});
  const wizardCopyTimerRef = useRef<number | null>(null);
  const wizardAbortRef = useRef<AbortController | null>(null);
  const wizardReqSeqRef = useRef(0);
  const tabMountedRef = useRef(true);

  useEffect(() => {
    tabMountedRef.current = true;
    return () => {
      tabMountedRef.current = false;
      wizardAbortRef.current?.abort();
      wizardAbortRef.current = null;
      if (wizardCopyTimerRef.current !== null) {
        window.clearTimeout(wizardCopyTimerRef.current);
        wizardCopyTimerRef.current = null;
      }
    };
  }, []);

  const handleReportAppId = useCallback((summary: PeerAppIdSummary) => {
    setReportedAppIds((prev) => {
      const existing = prev[summary.nodeKey];
      if (
        existing
        && existing.appId === summary.appId
        && existing.enabled === summary.enabled
        && existing.mode === summary.mode
        && existing.displayName === summary.displayName
      ) {
        return prev;
      }
      return {
        ...prev,
        [summary.nodeKey]: summary,
      };
    });
  }, []);

  const allReportedAppIds = useMemo(() => Object.values(reportedAppIds), [reportedAppIds]);

  const handleToggleWizard = async () => {
    const nextOpen = !wizardOpen;
    setWizardOpen(nextOpen);
    wizardAbortRef.current?.abort();
    wizardAbortRef.current = null;
    if (!nextOpen) {
      wizardReqSeqRef.current += 1;
      setWizardLoading(false);
      return;
    }
    const reqSeq = ++wizardReqSeqRef.current;
    const controller = new AbortController();
    wizardAbortRef.current = controller;
    setWizardLoading(true);
    try {
      const fetched = await fetchFeishuSetupTemplate(undefined, controller.signal);
      if (!tabMountedRef.current || reqSeq !== wizardReqSeqRef.current) return;
      setSetupTemplate(fetched);
    } catch {
      if (!tabMountedRef.current || reqSeq !== wizardReqSeqRef.current) return;
      setSetupTemplate(DEFAULT_FEISHU_SETUP_TEMPLATE);
    } finally {
      if (tabMountedRef.current && reqSeq === wizardReqSeqRef.current) {
        setWizardLoading(false);
      }
    }
  };

  const handleCopyPermissionsJson = async () => {
    const ok = await copyTextToClipboard(setupTemplate.permissionsJsonText);
    if (!tabMountedRef.current) return;
    if (ok) {
      setCopiedPermissions(true);
      if (wizardCopyTimerRef.current !== null) {
        window.clearTimeout(wizardCopyTimerRef.current);
      }
      wizardCopyTimerRef.current = window.setTimeout(() => {
        if (!tabMountedRef.current) return;
        setCopiedPermissions(false);
        wizardCopyTimerRef.current = null;
      }, 2_000);
    }
  };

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
    async (
      patch: FeishuBridgeConfigUpdatePatch,
      nodeId?: string,
    ): Promise<FeishuBridgeStatusResponse | null> => {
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

  const activeReportedAppIds = useMemo(() => {
    const activeKeys = new Set(
      managedNodes
        .filter((item) => item.reachability === 'local' || item.reachability === 'direct-online')
        .map((item) => item.nodeKey),
    );
    return allReportedAppIds.filter((item) => activeKeys.has(item.nodeKey));
  }, [allReportedAppIds, managedNodes]);

  return (
    <div className="space-y-4" data-testid="im-bridge-settings-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">飞书 IM · 总控 1v1 直连</h3>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="im-feishu-setup-wizard-toggle"
            aria-expanded={wizardOpen}
            onClick={() => void handleToggleWizard()}
            className={`inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium transition-colors [clip-path:var(--gba-cut-sm)] ${
              wizardOpen
                ? 'bg-[color-mix(in_srgb,var(--gba-blue)_18%,transparent)] text-primary'
                : 'bg-[var(--surface-bubble)] text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0" />
            <span>{wizardOpen ? '收起接入向导' : '自助接入向导'}</span>
          </button>

          <button
            type="button"
            data-testid="im-feishu-refresh-all-btn"
            aria-label="刷新状态"
            title="刷新状态"
            onClick={() => setRefreshTick((prev) => prev + 1)}
            className="friday-gba-btn-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center bg-[var(--surface-bubble)] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {wizardOpen && (
        <section
          data-testid="im-feishu-setup-wizard"
          aria-label="飞书 1v1 自助接入向导"
          className="friday-gba-card space-y-3 bg-[var(--surface-bubble)] p-4 text-xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-foreground">飞书 1v1 总控直连 · 自助配置向导</span>
                <span className="bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  仅限 1v1 私聊
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {setupTemplate.summary}
              </p>
            </div>
            {wizardLoading && <PixelBusyMatrix className="h-3 w-3 shrink-0" />}
          </div>

          <ol className="space-y-1.5 border-t border-[var(--surface-hairline)] pt-2.5 text-[11.5px]">
            {setupTemplate.steps.map((item) => (
              <li key={item.step} className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center bg-[color-mix(in_srgb,var(--gba-blue)_16%,transparent)] font-mono text-[10px] font-semibold text-primary">
                  {item.step}
                </span>
                <div className="min-w-0">
                  <span className="font-medium text-foreground">{item.title}：</span>
                  <span className="text-muted-foreground">{item.description}</span>
                </div>
              </li>
            ))}
          </ol>

          <div className="space-y-1.5 border-t border-[var(--surface-hairline)] pt-2.5">
            <div className="text-[11px] font-medium text-foreground">必需事件订阅（长连接 WebSocket）</div>
            <div className="space-y-1">
              {setupTemplate.requiredEvents.map((ev) => (
                <div
                  key={ev.eventType}
                  data-testid={`im-feishu-wizard-event-${ev.eventType}`}
                  className="flex flex-wrap items-center justify-between gap-2 border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 text-[11px]"
                >
                  <div className="flex items-center gap-2">
                    <code className="font-mono font-semibold text-primary">{ev.eventType}</code>
                    <span className="text-muted-foreground">{ev.title}</span>
                  </div>
                  <span className="bg-[color-mix(in_srgb,#10b981_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                    长连接 · 仅单聊
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-1.5 border-t border-[var(--surface-hairline)] pt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-foreground">
                最小权限批量导入 JSON（权限管理 → 批量导入）
              </span>
              <button
                type="button"
                data-testid="im-feishu-copy-permissions-btn"
                onClick={() => void handleCopyPermissionsJson()}
                className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11px] font-medium text-primary"
              >
                {copiedPermissions ? (
                  <>
                    <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                    <span>已复制权限 JSON</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>一键复制权限 JSON</span>
                  </>
                )}
              </button>
            </div>
            <pre
              data-testid="im-feishu-permissions-json-preview"
              className="max-h-[150px] overflow-auto border border-[var(--surface-hairline)] bg-[var(--surface-chat)] p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
            >
              {setupTemplate.permissionsJsonText}
            </pre>
          </div>
        </section>
      )}

      <div className="space-y-3">
        {managedNodes.map((entry) => (
          <FeishuNodeCard
            key={entry.nodeKey}
            entry={entry}
            initialLocalStatus={entry.reachability === 'local' ? (imBridge?.status ?? null) : null}
            initialLocalError={entry.reachability === 'local' ? (imBridge?.error ?? null) : null}
            refreshTick={refreshTick}
            otherNodeAppIds={activeReportedAppIds}
            onReportAppId={handleReportAppId}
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
