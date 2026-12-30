import { Check, Copy, ExternalLink, Loader2, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';

import type {
  QuotaAccountPoolState,
  QuotaAccountProtocol,
  QuotaAccountSummary,
  QuotaOfficialLoginFlowSnapshot,
  QuotaPoolProviderId,
} from '@shared/quota-contract';
import {
  resolveQuotaErrorMessage,
  sanitizeSafeQuotaServerMessage,
} from '@/modules/sidebar/hooks/useQuotaChange';
import {
  canAutoActivateNewAccount,
  closeOfficialAuthPopup,
  getQuotaAccountStorageKind,
  getQuotaSkippedSessions,
  hasIsolatedOfficialLogin,
  isOfficialLoginSessionBlocked,
  isSafeOfficialAuthUrl,
  OFFICIAL_LOGIN_POLL_INTERVAL_MS,
  preopenOfficialAuthWindow,
} from '@/modules/sidebar/utils/quotaOfficialLogin';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { QuotaChange } from '@/shared/types';
import { Dialog, DialogContent, FridaySelect, LLMProviderLogo } from '@/shared/ui';

type DialogQuotaChange = Exclude<QuotaChange, { action: 'capture' }>;

const MAX_TRANSIENT_POLL_FAILURES = 3;

type Props = {
  action: DialogQuotaChange['action'];
  account?: QuotaAccountSummary;
  provider: QuotaPoolProviderId;
  pool: QuotaAccountPoolState;
  title: string;
  machine: string;
  saving: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (change: DialogQuotaChange) => void;
};

const inputClass = 'friday-gba-input mt-2 h-10 w-full px-3 text-sm text-foreground';
const titles: Record<DialogQuotaChange['action'], string> = {
  add: '添加 API', edit: '编辑账号',
  remove: '移除账号', activate: '切换账号', reopen: '重开生效',
};

function validAddress(value: string) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && !url.search && !url.hash && !/\s/.test(value);
  } catch {
    return false;
  }
}

type GuideProps = Pick<Props, 'provider' | 'pool' | 'title' | 'machine' | 'onClose'> & {
  nodeId: string;
  unavailable: boolean;
  initialPopup?: Window | null;
  renewLabel?: string;
  onRefresh: () => void;
  onLoginCompleted: (flow: QuotaOfficialLoginFlowSnapshot) => void;
};

type LoginPhase = 'guard' | 'starting' | 'pending' | 'failed';

export function OfficialAccountGuide({
  provider, title, machine, pool, nodeId, unavailable, initialPopup, renewLabel, onClose, onRefresh, onLoginCompleted,
}: GuideProps) {
  const isolated = hasIsolatedOfficialLogin(pool);
  const blocked = !isolated && isOfficialLoginSessionBlocked(pool);
  const canStartNow = Boolean(nodeId && !blocked && !unavailable);
  const [phase, setPhase] = useState<LoginPhase>(() => (canStartNow ? 'starting' : 'guard'));
  const [flow, setFlow] = useState<QuotaOfficialLoginFlowSnapshot | null>(null);
  const [errorText, setErrorText] = useState('');
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [pasteValue, setPasteValue] = useState('');
  const [pasting, setPasting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pasteError, setPasteError] = useState('');
  const [copiedKey, setCopiedKey] = useState<'url' | 'code' | null>(null);

  const disposedRef = useRef(false);
  const runSeqRef = useRef(0);
  const completedRef = useRef(false);
  const activeFlowRef = useRef<{ flowId: string; nodeId: string; provider: QuotaPoolProviderId } | null>(null);
  const startControllerRef = useRef<AbortController | null>(null);
  const pollControllerRef = useRef<AbortController | null>(null);
  const pasteControllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popupRef = useRef<Window | null>(initialPopup ?? null);
  const poolRevisionRef = useRef(pool.revision);
  const onLoginCompletedRef = useRef(onLoginCompleted);

  useLayoutEffect(() => {
    poolRevisionRef.current = pool.revision;
    onLoginCompletedRef.current = onLoginCompleted;
  });

  const instruction = provider === 'agy' ? '手动运行 agy login'
    : provider === 'codex' ? '手动运行 codex login' : '手动运行 claude auth login';

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const cancelPendingFlow = useCallback((closePopupWindow = true) => {
    clearPollTimer();
    // Keep any in-flight loginStart response long enough to cancel a late server-side flow cleanly.
    startControllerRef.current = null;
    pollControllerRef.current?.abort();
    pollControllerRef.current = null;
    pasteControllerRef.current?.abort();
    pasteControllerRef.current = null;
    if (closePopupWindow && popupRef.current) {
      closeOfficialAuthPopup(popupRef.current);
      popupRef.current = null;
    }
    const active = activeFlowRef.current;
    if (active) {
      activeFlowRef.current = null;
      void api.quota.loginCancel(active.nodeId, active.flowId, active.provider).catch(() => undefined);
    }
  }, [clearPollTimer]);

  const handleFlowTerminal = useCallback((snapshot: QuotaOfficialLoginFlowSnapshot) => {
    clearPollTimer();
    activeFlowRef.current = null;
    if (popupRef.current) {
      closeOfficialAuthPopup(popupRef.current);
      popupRef.current = null;
    }
    if (snapshot.state === 'completed') {
      if (completedRef.current) return;
      completedRef.current = true;
      setPasteValue('');
      onLoginCompletedRef.current(snapshot);
      return;
    }
    const fallback = snapshot.state === 'expired'
      ? '登录已超时失效，请重新发起登录'
      : snapshot.state === 'cancelled'
        ? '登录已取消'
        : '官方登录未完成，请重试或改用普通终端手动登录';
    setFlow(snapshot);
    setErrorText(sanitizeSafeQuotaServerMessage(snapshot.message) ?? fallback);
    setPhase('failed');
  }, [clearPollTimer]);

  const schedulePoll = useCallback((flowId: string, seq: number, initialErrors = 0) => {
    function queueNext(consecutiveErrors: number) {
      clearPollTimer();
      if (disposedRef.current || seq !== runSeqRef.current) return;
      pollTimerRef.current = setTimeout(() => {
        pollTimerRef.current = null;
        if (disposedRef.current || seq !== runSeqRef.current) return;
        const controller = new AbortController();
        pollControllerRef.current?.abort();
        pollControllerRef.current = controller;
        void (async () => {
          try {
            const response = await api.quota.loginPoll(nodeId, flowId, provider, controller.signal);
            const next = await readApiJson<QuotaOfficialLoginFlowSnapshot>(response);
            if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) return;
            if (!next || next.flowId !== flowId || next.nodeId !== nodeId || next.provider !== provider) {
              throw new Error('登录状态响应异常');
            }
            if (next.state === 'pending') {
              setFlow(next);
              queueNext(0);
              return;
            }
            handleFlowTerminal(next);
          } catch (error) {
            if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) return;
            const isTerminalApiError = error instanceof ApiRequestError
              && (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429);
            const nextErrors = consecutiveErrors + 1;
            if (isTerminalApiError || nextErrors >= MAX_TRANSIENT_POLL_FAILURES) {
              activeFlowRef.current = null;
              setErrorText(resolveQuotaErrorMessage(error, '查询登录状态失败，请重试登录'));
              setPhase('failed');
              return;
            }
            queueNext(nextErrors);
          } finally {
            if (pollControllerRef.current === controller) {
              pollControllerRef.current = null;
            }
          }
        })();
      }, OFFICIAL_LOGIN_POLL_INTERVAL_MS);
    }
    queueNext(initialErrors);
  }, [clearPollTimer, handleFlowTerminal, nodeId, provider]);

  const beginLogin = useCallback((preopenedPopup: Window | null) => {
    cancelPendingFlow(true);
    const seq = ++runSeqRef.current;
    completedRef.current = false;
    popupRef.current = preopenedPopup;
    setPhase('starting');
    setFlow(null);
    setErrorText('');
    setPasteValue('');
    setPasteError('');
    setPopupBlocked(false);
    setSubmitted(false);

    const controller = new AbortController();
    startControllerRef.current = controller;
    void (async () => {
      try {
        const response = await api.quota.loginStart(
          nodeId,
          { provider, expectedRevision: poolRevisionRef.current, mode: 'auto' },
          controller.signal,
        );
        const started = await readApiJson<QuotaOfficialLoginFlowSnapshot>(response);
        if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) {
          closeOfficialAuthPopup(popupRef.current);
          popupRef.current = null;
          if (started?.flowId && started.state === 'pending') {
            void api.quota.loginCancel(nodeId, started.flowId, provider).catch(() => undefined);
          }
          return;
        }
        if (!started || !started.flowId || started.nodeId !== nodeId || started.provider !== provider) {
          throw new Error('登录响应格式异常');
        }
        if (started.state !== 'pending') {
          handleFlowTerminal(started);
          return;
        }

        activeFlowRef.current = { flowId: started.flowId, nodeId, provider };
        setFlow(started);
        setPhase('pending');

        const safeUrl = isSafeOfficialAuthUrl(started.authUrl) ? started.authUrl.trim() : null;
        const shouldAutoNavigate = started.mode !== 'device_code' && Boolean(safeUrl);
        if (shouldAutoNavigate && safeUrl && popupRef.current && !popupRef.current.closed) {
          const popup = popupRef.current;
          try {
            popup.opener = null;
          } catch { /* ignore */ }
          try {
            popup.location.replace(safeUrl);
            setPopupBlocked(false);
          } catch {
            closeOfficialAuthPopup(popup);
            popupRef.current = null;
            setPopupBlocked(true);
          }
        } else {
          closeOfficialAuthPopup(popupRef.current);
          popupRef.current = null;
          if (started.mode !== 'device_code') {
            setPopupBlocked(true);
          }
        }

        schedulePoll(started.flowId, seq, 0);
      } catch (error) {
        if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) {
          closeOfficialAuthPopup(popupRef.current);
          popupRef.current = null;
          return;
        }
        closeOfficialAuthPopup(popupRef.current);
        popupRef.current = null;
        setErrorText(resolveQuotaErrorMessage(error, '发起官方登录失败，请稍后重试或改用普通终端手动登录'));
        setPhase('failed');
      } finally {
        if (startControllerRef.current === controller) {
          startControllerRef.current = null;
        }
      }
    })();
  }, [cancelPendingFlow, handleFlowTerminal, nodeId, provider, schedulePoll]);

  const initialCanStartRef = useRef(canStartNow);
  const beginLoginRef = useRef(beginLogin);
  const cancelPendingFlowRef = useRef(cancelPendingFlow);

  useLayoutEffect(() => {
    beginLoginRef.current = beginLogin;
    cancelPendingFlowRef.current = cancelPendingFlow;
  });

  useEffect(() => {
    disposedRef.current = false;
    if (initialCanStartRef.current) {
      const preopened = popupRef.current;
      popupRef.current = null;
      beginLoginRef.current(preopened);
    } else {
      closeOfficialAuthPopup(popupRef.current);
      popupRef.current = null;
      setPhase('guard');
    }
    return () => {
      disposedRef.current = true;
      runSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setPasteValue('');
      cancelPendingFlowRef.current(true);
    };
  }, [nodeId, provider]);

  function handleClose() {
    disposedRef.current = true;
    runSeqRef.current += 1;
    cancelPendingFlow(true);
    onClose();
  }

  function handleRetry() {
    if (!nodeId || blocked || unavailable) return;
    disposedRef.current = false;
    const preopened = preopenOfficialAuthWindow();
    beginLogin(preopened);
  }

  function openManualShell() {
    if (!nodeId || blocked) return;
    disposedRef.current = true;
    runSeqRef.current += 1;
    cancelPendingFlow(true);
    onClose();
    // CompanionTerminalDockHost accepts a node-scoped shell without a command or an agent identity.
    window.dispatchEvent(new CustomEvent('friday:open-companion-terminal', {
      detail: { nodeId, isPlainShell: true, focus: true },
    }));
  }

  function handleCopy(text: string, key: 'url' | 'code') {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopiedKey(key);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey(null);
    }, 2000);
  }

  async function handlePasteSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pasting || submitted || !flow || flow.state !== 'pending') return;
    const trimmed = pasteValue.trim();
    if (!trimmed) {
      setPasteError('请粘贴浏览器回调地址或授权码');
      return;
    }
    const seq = runSeqRef.current;
    const controller = new AbortController();
    pasteControllerRef.current?.abort();
    pasteControllerRef.current = controller;
    setPasting(true);
    setPasteError('');
    try {
      const response = await api.quota.loginPaste(
        nodeId,
        flow.flowId,
        { provider, value: trimmed },
        controller.signal,
      );
      const updated = await readApiJson<QuotaOfficialLoginFlowSnapshot>(response);
      if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) return;
      if (!updated || updated.flowId !== flow.flowId || updated.nodeId !== nodeId || updated.provider !== provider) {
        throw new Error('回调提交响应异常');
      }
      setPasteValue('');
      if (updated.state === 'pending') {
        setSubmitted(true);
        setFlow(updated);
        schedulePoll(updated.flowId, seq, 0);
      } else {
        handleFlowTerminal(updated);
      }
    } catch (error) {
      if (disposedRef.current || controller.signal.aborted || seq !== runSeqRef.current) return;
      setPasteError(resolveQuotaErrorMessage(error, '提交授权回调失败，请核对后重试'));
    } finally {
      if (pasteControllerRef.current === controller) {
        pasteControllerRef.current = null;
      }
      if (!disposedRef.current && seq === runSeqRef.current) {
        setPasting(false);
      }
    }
  }

  const safeAuthUrl = isSafeOfficialAuthUrl(flow?.authUrl) ? flow.authUrl.trim() : null;
  const showPasteBox = Boolean(flow && (flow.mode === 'paste_code' || flow.supportsPaste));
  const showDeviceCode = Boolean(flow && flow.mode === 'device_code');
  const hasExistingAccounts = Boolean(pool.activeAccountId || pool.accounts.length > 0);
  const heading = renewLabel ? `重新登录 ${title}` : `添加 ${title} 官方号`;
  const pasteFormId = `quota-paste-${provider}`;
  const showPasteSubmit = phase === 'pending' && showPasteBox && !showDeviceCode;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) handleClose(); }}>
      <DialogContent aria-label={heading} className="max-w-[464px] border-t-[3px] border-primary p-0">
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] px-6 py-4">
          <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold">
            <LLMProviderLogo provider={provider} className="h-4 w-4 shrink-0" />
            <span className="truncate">{heading}</span>
          </h2>
          <button type="button" aria-label="关闭" className="p-1 text-muted-foreground hover:text-foreground" onClick={handleClose}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-4 break-words px-6 py-5 text-sm leading-6">
          {!isolated && (
            <p className="text-xs text-muted-foreground">目标机器 · {machine}</p>
          )}
          {renewLabel && (
            <p className="truncate text-sm font-medium" title={renewLabel}>{renewLabel}</p>
          )}

          {phase === 'guard' ? (
            blocked ? (
              <p>有会话正在运行、被占用或留有草稿。请先等待会话空闲、处理草稿，再刷新额度。</p>
            ) : unavailable || !nodeId ? (
              <p>正在等待额度状态同步，请稍候或点击刷新额度确认当前登录和会话状态后再继续。</p>
            ) : (
              <p data-testid="quota-login-ready">当前登录和会话状态已就绪，点击下方按钮即可打开官方登录页。</p>
            )
          ) : phase === 'starting' ? (
            <div className="flex items-center gap-2 text-muted-foreground" data-testid="quota-login-starting">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
              <span>正在发起官方登录，请稍候…</span>
            </div>
          ) : phase === 'pending' && flow ? (
            <div className="space-y-3" data-testid="quota-login-pending" data-login-mode={flow.mode}>
              {hasExistingAccounts && !isolated && (
                <p className="text-xs text-muted-foreground">
                  原已保存账号保留在备用列表，随时可切回。
                </p>
              )}

              {showDeviceCode ? (
                <>
                  <p>请先复制下方一次性验证码，再打开官方验证页输入以完成授权。</p>
                  {flow.userCode && (
                    <div className="flex items-center justify-between gap-3 border border-[var(--surface-hairline)] bg-[var(--surface-hover)] px-3.5 py-2.5">
                      <code data-testid="quota-login-device-code" className="font-mono text-base font-semibold tracking-widest text-foreground">
                        {flow.userCode}
                      </code>
                      <button
                        type="button"
                        className="friday-gba-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1 text-xs"
                        onClick={() => handleCopy(flow.userCode ?? '', 'code')}
                      >
                        {copiedKey === 'code' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedKey === 'code' ? '已复制' : '复制验证码'}
                      </button>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {safeAuthUrl && (
                      <a
                        href={safeAuthUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="quota-login-open-link"
                        className="friday-gba-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />打开验证页
                      </a>
                    )}
                    {safeAuthUrl && (
                      <button
                        type="button"
                        className="friday-gba-btn-secondary inline-flex items-center gap-1 px-3 py-2 text-xs"
                        onClick={() => handleCopy(safeAuthUrl, 'url')}
                      >
                        {copiedKey === 'url' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedKey === 'url' ? '已复制' : '复制链接'}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                    <span>正在等待授权完成…</span>
                  </div>
                </>
              ) : showPasteBox ? (
                <>
                  <form id={pasteFormId} autoComplete="off" onSubmit={(event) => void handlePasteSubmit(event)}>
                    <input
                      type="password"
                      className="friday-gba-input h-10 w-full px-3 text-sm text-foreground"
                      aria-label="授权码或回调地址"
                      data-testid="quota-login-paste-input"
                      placeholder="粘贴授权码或回调地址"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      disabled={pasting || submitted}
                      value={pasteValue}
                      onChange={(event) => {
                        setPasteValue(event.target.value);
                        if (pasteError) setPasteError('');
                      }}
                    />
                    {pasteError && (
                      <p role="alert" className="mt-2 text-xs text-rose-700 dark:text-rose-300">
                        {pasteError}
                      </p>
                    )}
                  </form>
                  {safeAuthUrl && (
                    <a
                      href={safeAuthUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="quota-login-open-link"
                      className={
                        popupBlocked
                          ? 'friday-gba-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium'
                          : 'inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline'
                      }
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {popupBlocked ? '打开官方登录页' : '重新打开登录页'}
                    </a>
                  )}
                </>
              ) : (
                <>
                  {!popupBlocked ? (
                    <div role="status" className="flex items-center gap-2">
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      <span>等待浏览器授权…</span>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      浏览器未能自动打开官方登录页，请点击下方按钮完成授权。
                    </p>
                  )}
                  {safeAuthUrl && (
                    <a
                      href={safeAuthUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="quota-login-open-link"
                      className={
                        popupBlocked
                          ? 'friday-gba-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium'
                          : 'inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline'
                      }
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {popupBlocked ? '打开官方登录页' : '重新打开登录页'}
                    </a>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="space-y-2" data-testid="quota-login-failed">
              <p role="alert" className="text-rose-600 dark:text-rose-400">
                {errorText || '官方登录未完成，请重试。'}
              </p>
            </div>
          )}

          {!isolated && (phase !== 'guard' || canStartNow) && (
            <details className="border-t border-[var(--surface-hairline)] pt-3 text-xs text-muted-foreground" data-testid="quota-login-manual-fallback">
              <summary className="cursor-pointer select-none hover:text-foreground">
                改用普通终端手动登录
              </summary>
              <div className="mt-2 space-y-2 leading-5">
                <p>在「{machine}」的普通终端{instruction}，完成后点击额度页「刷新额度」即可自动保存。</p>
                <button
                  type="button"
                  className="friday-gba-btn-secondary px-3 py-1 text-xs"
                  onClick={openManualShell}
                >
                  打开普通终端
                </button>
              </div>
            </details>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-3 border-t border-[var(--surface-hairline)] px-6 py-4 text-sm">
          {phase === 'guard' ? (
            canStartNow ? (
              <>
                <button type="button" className="friday-gba-btn-secondary px-4 py-2" onClick={handleClose}>关闭</button>
                <button type="button" data-testid="quota-login-start-btn" className="friday-gba-btn-primary px-4 py-2" onClick={handleRetry}>开始官方登录</button>
              </>
            ) : (
              <>
                <button type="button" className="friday-gba-btn-secondary px-4 py-2" onClick={handleClose}>关闭引导</button>
                <button type="button" className="friday-gba-btn-primary px-4 py-2" onClick={() => { handleClose(); onRefresh(); }}>刷新额度</button>
              </>
            )
          ) : phase === 'failed' ? (
            <>
              <button type="button" className="friday-gba-btn-secondary px-4 py-2" onClick={handleClose}>关闭</button>
              <button type="button" className="friday-gba-btn-primary px-4 py-2" onClick={handleRetry}>重试登录</button>
            </>
          ) : (
            <>
              <button type="button" className="friday-gba-btn-secondary px-4 py-2" onClick={handleClose}>取消</button>
              {showPasteSubmit && (
                <button
                  type="submit"
                  form={pasteFormId}
                  data-testid="quota-login-paste-submit"
                  disabled={pasting || submitted || !pasteValue.trim()}
                  className="friday-gba-btn-primary inline-flex items-center gap-1.5 px-4 py-2 disabled:opacity-50"
                >
                  {(pasting || submitted) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {pasting || submitted ? '提交中…' : '提交'}
                </button>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function QuotaAccountDialog({
  action, account, provider, pool, title, machine, saving, error, onClose, onSubmit,
}: Props) {
  const editing = action === 'edit';
  const apiForm = action === 'add' || (editing && account?.kind === 'api');
  const heading = editing && apiForm ? '编辑 API' : titles[action];
  // Secrets only live in the input until submission or unmount, never in a React draft.
  const secret = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const field = secret.current;
    return () => { if (field) field.value = ''; };
  }, []);
  // AGY supports both its native Gemini configuration and the OpenAI-compatible gateway.
  const [protocol, setProtocol] = useState<QuotaAccountProtocol>(account?.protocol ?? 'agy-openai');
  // A saved key is only reusable on its original protocol, host and port.
  const initialUrl = account?.baseUrl && validAddress(account.baseUrl) ? account.baseUrl : '';
  const [address, setAddress] = useState(initialUrl);
  const changedOrigin = editing && apiForm && (!initialUrl || !validAddress(address)
    || new URL(address).origin !== new URL(initialUrl).origin);
  // Validation messages use fixed strings and never echo request values.
  const [validation, setValidation] = useState('');
  const { sessions } = pool;
  const skippedReasonByPty = new Map(
    getQuotaSkippedSessions(sessions).map((entry) => [entry.ptyKey, entry.reason]),
  );
  const targets = sessions.sessions.filter(
    (s) => s.needsReopen && s.sessionId && s.canReopenNow && !s.busy && !s.hasDraft && !s.blockedReason
      && skippedReasonByPty.get(s.ptyKey) !== 'shared_session',
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setValidation('');
    const version = { provider, expectedRevision: pool.revision };
    const form = event.currentTarget;
    const read = (key: string) => (form.elements.namedItem(key) as HTMLInputElement | null)?.value.trim() || '';
    if (action === 'reopen') {
      if (!targets.length) return;
      return onSubmit({ ...version, action, ptyKeys: targets.map((target) => target.ptyKey) });
    }
    if (action === 'remove' || action === 'activate') {
      if (!account) return;
      if (action === 'remove') return onSubmit({ ...version, action, id: account.id });
      const idempotencyKey = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      return onSubmit({ ...version, action, id: account.id, idempotencyKey });
    }
    const label = read('label');
    if (!label) return setValidation('请填写名称');
    if (!apiForm && account) return onSubmit({ ...version, action: 'edit', label, id: account.id });
    const baseUrl = read('baseUrl');
    if (!validAddress(baseUrl)) return setValidation('请填写不含登录信息、查询参数或片段的 HTTP 或 HTTPS 地址');
    const apiKey = secret.current?.value.trim();
    if (!editing && !apiKey) return setValidation('请填写密钥');
    if (editing && !apiKey && (!initialUrl || new URL(baseUrl).origin !== new URL(initialUrl).origin)) {
      return setValidation('接口来源已更改，请重新输入密钥');
    }
    const model = read('model');
    if (provider === 'agy' && !model) return setValidation('请填写目标服务支持的模型名');
    const fields = { ...version, label, baseUrl, model: model || null,
      ...(provider === 'agy' ? { protocol } : {}) };
    if (secret.current) secret.current.value = '';
    if (editing && account) {
      onSubmit({ ...fields, action: 'edit', id: account.id, ...(apiKey ? { apiKey } : {}) });
    } else if (apiKey) {
      const chooseDefault = canAutoActivateNewAccount(pool);
      onSubmit({ ...fields, action: 'add', kind: 'api', apiKey, ...(chooseDefault ? { activate: true } : {}) });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent aria-label={heading} className="max-w-[456px] border-t-[3px] border-primary p-0">
        <form autoComplete="off" onSubmit={submit}>
          <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] px-6 py-4">
            <h2 className="text-base font-semibold">{heading}</h2>
            <button type="button" aria-label="关闭" className="p-1 text-muted-foreground hover:text-foreground" disabled={saving} onClick={onClose}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <fieldset disabled={saving} className="min-w-0 space-y-4 px-6 py-5 text-sm">
            <div className="flex items-center gap-2 text-[13px]">
              <LLMProviderLogo provider={provider} />
              <strong>{title}</strong><span className="truncate text-muted-foreground">· {machine}</span>
            </div>
            {action === 'reopen' ? (
              <p>仅按原会话号重开 {targets.length} 个空闲会话。忙中、有草稿、外部占用或无法续接的会话会跳过。</p>
            ) : action === 'activate' ? (
              <div className="space-y-2 break-words">
                <p>将「{account?.label}」设为本机默认账号。</p>
                {pool.sessions.sessions.length > 0 && (
                  <ul
                    data-testid="quota-activate-session-list"
                    className="max-h-44 space-y-1 overflow-y-auto text-xs text-muted-foreground"
                  >
                    {pool.sessions.sessions.map((s, index) => {
                      const isSharedSession =
                        (s.blockedReason as string | null) === 'shared_session'
                        || skippedReasonByPty.get(s.ptyKey) === 'shared_session';
                      return (
                        <li key={s.ptyKey} className="flex items-center justify-between gap-2">
                          <span className="truncate">{s.agentName || `会话 ${index + 1}`}</span>
                          <span className="shrink-0">
                            {isSharedSession
                              ? '共享会话，跳过重开'
                              : s.blockedReason === 'external_locked' || !s.sessionId
                                ? '保留原会话'
                                : s.hasDraft
                                  ? '有草稿，延后重开'
                                  : s.busy
                                    ? '工作中，空闲后重开'
                                    : '可续接时自动重开'}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <p className="text-xs text-muted-foreground">忙碌或有草稿的会话不会立即中断。</p>
              </div>
            ) : action === 'remove' ? (
              <div className="space-y-2 break-words">
                <p>从这台设备的 FRIDAY 账号列表中移除「{account?.label}」？</p>
                <p className="text-xs text-muted-foreground">
                  {getQuotaAccountStorageKind(account) === 'managed_dir'
                    ? '移除后将清理该账号的独立配置目录与凭据，历史会话会保留。'
                    : account?.isActive
                      ? '当前登录仍然有效，历史会话会保留。'
                      : '当前账号和历史会话不受影响。'}
                </p>
              </div>
            ) : (
              <>
                <label className="block">名称
                  <input className={inputClass} name="label" required maxLength={80}
                    defaultValue={account?.label ?? ''} />
                </label>
                {apiForm && (
                  <>
                    {provider === 'agy' && <div className="space-y-2">
                      <span>接口协议</span>
                      <FridaySelect ariaLabel="接口协议" size="lg" value={protocol} disabled={saving}
                        options={[{ value: 'agy-openai', label: 'OpenAI 兼容' }, { value: 'agy-gemini-native', label: 'Gemini 原生' }]}
                        onChange={(value) => setProtocol(value === 'agy-gemini-native' ? value : 'agy-openai')} />
                    </div>}
                    <label className="block">接口地址
                      <input className={inputClass} name="baseUrl" type="url" required autoComplete="off" spellCheck={false}
                        placeholder="https://api.example.com" value={address} onChange={(event) => setAddress(event.target.value)} />
                    </label>
                    <label className="block">密钥
                      <input className={inputClass} ref={secret} type="password" required={!editing || changedOrigin}
                        autoComplete="new-password" spellCheck={false} placeholder={editing && !changedOrigin ? '已保存，留空保留原密钥' : '请输入 API 密钥'} />
                    </label>
                    {changedOrigin && <p className="text-xs text-[var(--gba-gold-text)]">接口来源已更改，请重新输入密钥</p>}
                    <label className="block">{provider === 'agy' ? '模型（必填）' : '模型（可选）'}
                      <input className={inputClass} name="model" required={provider === 'agy'} defaultValue={account?.model || ''}
                        placeholder={provider === 'agy' ? '请输入目标服务支持的模型名' : '使用默认模型'} />
                    </label>
                  </>
                )}
              </>
            )}
            {(validation || error) && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{validation || error}</p>}
          </fieldset>
          <div className="flex justify-end gap-3 border-t border-[var(--surface-hairline)] px-6 py-4 text-sm">
            <button type="button" className="friday-gba-btn-secondary px-4 py-2" disabled={saving} onClick={onClose}>取消</button>
            <button type="submit" className="friday-gba-btn-primary px-4 py-2 disabled:opacity-50" disabled={saving || (action === 'reopen' && !targets.length)}>
              {saving ? '处理中…' : action === 'remove' ? '确认移除' : action === 'activate' ? '确认切换' : action === 'reopen' ? '确认重开' : '保存'}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
