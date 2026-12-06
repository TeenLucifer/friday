import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageSquare,
  RefreshCw,
  Save,
  Unlink,
} from 'lucide-react';

import { useImBridgeOptional } from '@/modules/im-bridge';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeMode,
  FeishuBridgeTestResponse,
  ImChannelBinding,
  ImSyncMode,
} from '@/shared/types';

function resolveStatusIndicator(
  enabled: boolean,
  state: string | undefined,
  connected: boolean | undefined,
  botName: string | null | undefined,
): { label: string; dotClass: string; textClass: string } {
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

/** Minimalist Settings ("im" tab) for the FRIDAY <-> Feishu IM bridge. */
export default function ImBridgeSettingsTab() {
  const imBridge = useImBridgeOptional();
  const status = imBridge?.status ?? null;
  const config = status?.config;
  const runtime = status?.runtime;
  const bindings = status?.bindings ?? [];

  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<FeishuBridgeMode>('lark-cli');
  const [appId, setAppId] = useState('');
  const [appSecretDraft, setAppSecretDraft] = useState('');
  const [ownerOpenId, setOwnerOpenId] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [defaultSyncMode, setDefaultSyncMode] = useState<ImSyncMode>('all');

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<FeishuBridgeTestResponse | null>(null);

  const [syncingAll, setSyncingAll] = useState(false);
  const [syncAllSummary, setSyncAllSummary] = useState<{ syncedCount: number; errors: string[] } | null>(null);
  const [bindingBusyId, setBindingBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!config) return;
    setEnabled(Boolean(config.enabled));
    setMode(config.mode === 'sdk' ? 'sdk' : 'lark-cli');
    setAppId(config.appId ?? '');
    setAppSecretDraft('');
    setOwnerOpenId(config.ownerOpenId ?? '');
    setOwnerName(config.ownerName ?? '');
    setDefaultSyncMode(config.defaultSyncMode === 'important' ? 'important' : 'all');
  }, [config]);

  if (!imBridge) {
    return (
      <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
        飞书同步服务暂不可用。
      </div>
    );
  }

  const statusIndicator = resolveStatusIndicator(
    enabled,
    runtime?.state,
    runtime?.connected,
    runtime?.botName || testResult?.botName,
  );
  const detectedOwnerLabel =
    ownerName
    || runtime?.larkCliOwnerName
    || runtime?.ownerName
    || testResult?.ownerName
    || ownerOpenId
    || runtime?.larkCliOwnerOpenId
    || runtime?.ownerOpenId
    || '';

  const buildConfigPatch = (override?: Partial<FeishuBridgeConfigPatch>): FeishuBridgeConfigPatch => ({
    enabled,
    mode,
    defaultSyncMode,
    ownerOpenId: ownerOpenId.trim(),
    ...(ownerName.trim() ? { ownerName: ownerName.trim() } : {}),
    ...(mode === 'sdk' ? { appId: appId.trim() } : {}),
    ...(mode === 'sdk' && appSecretDraft.trim() ? { appSecret: appSecretDraft.trim() } : {}),
    ...override,
  });

  const handleToggleEnabled = async () => {
    const nextEnabled = !enabled;
    setEnabled(nextEnabled);
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      await imBridge.updateConfig(buildConfigPatch({ enabled: nextEnabled }));
    } catch (err) {
      setEnabled(!nextEnabled);
      setSaveError(err instanceof Error ? err.message : '切换飞书开关失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAdvanced = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      await imBridge.updateConfig(buildConfigPatch());
      setAppSecretDraft('');
      setSaveNotice('已保存并生效');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setSaveError(null);
    try {
      const payload =
        mode === 'sdk'
          ? {
              mode,
              ...(appId.trim() ? { appId: appId.trim() } : {}),
              ...(appSecretDraft.trim() ? { appSecret: appSecretDraft.trim() } : {}),
            }
          : { mode };
      const result = await imBridge.testConnection(payload);
      setTestResult(result);
      if (result.reachable) {
        if (!ownerOpenId.trim() && result.ownerOpenId) setOwnerOpenId(result.ownerOpenId);
        if (!ownerName.trim() && result.ownerName) setOwnerName(result.ownerName);
      }
    } catch (err) {
      setTestResult({
        ok: false,
        reachable: false,
        error: err instanceof Error ? err.message : '连接测试失败',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSyncAllProjects = async () => {
    setSyncingAll(true);
    setSyncAllSummary(null);
    setSaveError(null);
    try {
      const result = await imBridge.syncAllProjects({ syncMode: defaultSyncMode });
      setSyncAllSummary({
        syncedCount: result.synced.length,
        errors: result.errors.map((item) => item.error || item.title || item.fridayChannelId || '同步失败'),
      });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '同步项目群失败');
    } finally {
      setSyncingAll(false);
    }
  };

  const handleBindingModeChange = async (binding: ImChannelBinding, nextMode: ImSyncMode) => {
    if (binding.syncMode === nextMode) return;
    setBindingBusyId(String(binding.id));
    setSaveError(null);
    try {
      await imBridge.updateBinding(binding.id, { syncMode: nextMode });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '切换同步模式失败');
    } finally {
      setBindingBusyId(null);
    }
  };

  const handleBindingDelete = async (binding: ImChannelBinding) => {
    setBindingBusyId(String(binding.id));
    setSaveError(null);
    try {
      await imBridge.deleteBinding(binding.id);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '解除绑定失败');
    } finally {
      setBindingBusyId(null);
    }
  };

  return (
    <div className="space-y-5" data-testid="im-bridge-settings-tab">
      {/* 1. Primary Status Card */}
      <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <MessageSquare className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">飞书</h3>
                <span
                  data-testid="im-feishu-status-badge"
                  className={`inline-flex items-center gap-1.5 text-xs font-medium ${statusIndicator.textClass}`}
                >
                  <span className={`h-2 w-2 rounded-full ${statusIndicator.dotClass}`} aria-hidden="true" />
                  <span className="truncate">{statusIndicator.label}</span>
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="开启飞书同步"
            data-testid="im-feishu-enabled-toggle"
            disabled={saving}
            onClick={() => void handleToggleEnabled()}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-50 ${
              enabled ? 'border-emerald-500 bg-emerald-500' : 'border-border bg-muted'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                enabled ? 'translate-x-5' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-testid="im-feishu-sync-all-btn"
            disabled={!enabled || syncingAll}
            title={enabled ? '将所有活跃项目群一键同步到飞书' : '请先打开右上角飞书开关'}
            onClick={() => void handleSyncAllProjects()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {syncingAll ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            <span>一键同步所有项目群</span>
          </button>

          {!enabled && (
            <span className="text-[11px] text-muted-foreground">打开开关即可同步项目群</span>
          )}

          {syncAllSummary && (
            <span
              data-testid="im-feishu-sync-all-result"
              className="text-xs text-emerald-600 dark:text-emerald-400"
            >
              已同步 {syncAllSummary.syncedCount} 个项目群
              {syncAllSummary.errors.length > 0 ? `（${syncAllSummary.errors.length} 个失败）` : ''}
            </span>
          )}
        </div>

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          仅响应你的飞书账号 · 在群内可 @机器人 对话，开通群全量消息权限后免 @
        </p>

        {(runtime?.lastError || saveError || imBridge.error) && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{saveError || runtime?.lastError || imBridge.error}</span>
          </div>
        )}
      </section>

      {/* 2. Synced Channels List */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <h4 className="text-xs font-medium text-muted-foreground">
            已同步的群{bindings.length > 0 ? ` (${bindings.length})` : ''}
          </h4>
        </div>

        {bindings.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/80 px-4 py-5 text-center text-xs text-muted-foreground">
            暂无已同步的群，点击上方「一键同步所有项目群」或在聊天顶栏点「飞书」即可同步
          </div>
        ) : (
          <div className="divide-y divide-border/60 rounded-xl border border-border bg-card">
            {bindings.map((binding) => {
              const rowBusy = bindingBusyId === String(binding.id);
              const primaryLabel = binding.fridayChannelTitle || binding.fridayChannelId;
              const externalLabel = binding.externalChatName || binding.externalChatId;
              return (
                <div
                  key={String(binding.id)}
                  data-testid={`im-binding-row-${binding.id}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate text-xs font-medium text-foreground"
                      title={externalLabel && externalLabel !== primaryLabel ? `${primaryLabel} ↔ ${externalLabel}` : primaryLabel}
                    >
                      {primaryLabel}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <div className="inline-flex rounded-md border border-border/70 bg-muted/40 p-0.5 text-[11px]">
                      <button
                        type="button"
                        data-testid={`im-binding-mode-all-${binding.id}`}
                        disabled={rowBusy}
                        onClick={() => void handleBindingModeChange(binding, 'all')}
                        className={`rounded px-2 py-0.5 font-medium transition-colors ${
                          binding.syncMode === 'all'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        全量
                      </button>
                      <button
                        type="button"
                        data-testid={`im-binding-mode-important-${binding.id}`}
                        disabled={rowBusy}
                        onClick={() => void handleBindingModeChange(binding, 'important')}
                        className={`rounded px-2 py-0.5 font-medium transition-colors ${
                          binding.syncMode === 'important'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        仅重要
                      </button>
                    </div>

                    <button
                      type="button"
                      data-testid={`im-binding-unbind-${binding.id}`}
                      aria-label="解除绑定"
                      title="解除绑定"
                      disabled={rowBusy}
                      onClick={() => void handleBindingDelete(binding)}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                    >
                      {rowBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Unlink className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. Collapsible Advanced Settings (collapsed by default) */}
      <section className="rounded-xl border border-border/70 bg-muted/20">
        <button
          type="button"
          data-testid="im-feishu-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <span className="inline-flex items-center gap-1.5">
            {advancedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>高级设置</span>
          </span>
          <span className="text-[11px] text-muted-foreground/80">
            {mode === 'sdk' ? '自建飞书应用' : '本机自动直连'}
          </span>
        </button>

        {advancedOpen && (
          <form
            data-testid="im-feishu-advanced-panel"
            onSubmit={(event) => void handleSaveAdvanced(event)}
            className="space-y-4 border-t border-border/60 px-3.5 py-3.5"
          >
            {/* Transport Mode */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">接入方式</div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-testid="im-feishu-mode-lark-cli"
                  onClick={() => setMode('lark-cli')}
                  className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                    mode === 'lark-cli'
                      ? 'border-primary bg-primary/5 text-foreground'
                      : 'border-border bg-background/70 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  本机自动直连
                </button>
                <button
                  type="button"
                  data-testid="im-feishu-mode-sdk"
                  onClick={() => setMode('sdk')}
                  className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                    mode === 'sdk'
                      ? 'border-primary bg-primary/5 text-foreground'
                      : 'border-border bg-background/70 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  自建飞书应用
                </button>
              </div>
            </div>

            {mode === 'lark-cli' ? (
              <div
                data-testid="im-feishu-lark-cli-panel"
                className="rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-[11px] text-muted-foreground"
              >
                自动复用本机已登录的飞书机器人
                {detectedOwnerLabel ? `（当前白名单：${detectedOwnerLabel}）` : ''}。
              </div>
            ) : (
              <div data-testid="im-feishu-sdk-panel" className="grid gap-2.5 sm:grid-cols-2">
                <label className="space-y-1 text-[11px]">
                  <span className="font-medium text-muted-foreground">App ID</span>
                  <input
                    type="text"
                    data-testid="im-feishu-app-id-input"
                    value={appId}
                    onChange={(event) => setAppId(event.target.value)}
                    placeholder="cli_xxxxxxxxxxxxxxxx"
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                  />
                </label>

                <label className="space-y-1 text-[11px]">
                  <span className="font-medium text-muted-foreground">App Secret</span>
                  <input
                    type="password"
                    data-testid="im-feishu-app-secret-input"
                    value={appSecretDraft}
                    onChange={(event) => setAppSecretDraft(event.target.value)}
                    placeholder={
                      config?.hasAppSecret
                        ? `已保存（${config.appSecretMasked || '******'}），留空保留`
                        : '输入 App Secret'
                    }
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                  />
                </label>

                <label className="space-y-1 text-[11px] sm:col-span-2">
                  <span className="font-medium text-muted-foreground">老板飞书账号 open_id</span>
                  <input
                    type="text"
                    data-testid="im-feishu-owner-open-id-input"
                    value={ownerOpenId}
                    onChange={(event) => setOwnerOpenId(event.target.value)}
                    placeholder="ou_xxxxxxxxxxxxxxxx（留空可由测试连接自动识别）"
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                  />
                </label>
              </div>
            )}

            {/* Default Sync Mode */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">新建同步默认模式</div>
              <div className="inline-flex rounded-lg border border-border/70 bg-background/70 p-0.5 text-xs">
                <button
                  type="button"
                  data-testid="im-feishu-default-sync-all"
                  onClick={() => setDefaultSyncMode('all')}
                  className={`rounded-md px-3 py-1 font-medium transition-colors ${
                    defaultSyncMode === 'all'
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  全量同步
                </button>
                <button
                  type="button"
                  data-testid="im-feishu-default-sync-important"
                  onClick={() => setDefaultSyncMode('important')}
                  className={`rounded-md px-3 py-1 font-medium transition-colors ${
                    defaultSyncMode === 'important'
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  仅重要提醒
                </button>
              </div>
            </div>

            {testResult && (
              <div
                data-testid="im-feishu-test-result"
                className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                  testResult.reachable
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-destructive/40 bg-destructive/10 text-destructive'
                }`}
              >
                {testResult.reachable ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {testResult.reachable
                    ? `连接成功${testResult.botName ? `：${testResult.botName}` : ''}`
                    : `连接失败：${testResult.error || '无法连接到飞书服务'}`}
                </span>
              </div>
            )}

            {saveNotice && (
              <div
                role="status"
                className="text-xs text-emerald-600 dark:text-emerald-400"
              >
                {saveNotice}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="im-feishu-test-btn"
                disabled={testing}
                onClick={() => void handleTestConnection()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              >
                {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                <span>测试连接</span>
              </button>

              <button
                type="submit"
                data-testid="im-feishu-save-btn"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存设置</span>
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
