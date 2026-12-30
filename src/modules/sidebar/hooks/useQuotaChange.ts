import { useLayoutEffect, useRef, useState } from 'react';

import type {
  QuotaAccountMutationResponse,
  QuotaAccountSummary,
  QuotaActivateAccountResponse,
  QuotaDeleteAccountResponse,
  QuotaSessionReopenResponse,
} from '@shared/quota-contract';
import {
  getQuotaSkippedSessions,
  type QuotaSkippedSessionItem,
} from '@/modules/sidebar/utils/quotaOfficialLogin';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { ProviderQuotaSnapshot, QuotaChange } from '@/shared/types';

type DialogQuotaChange = Exclude<QuotaChange, { action: 'capture' }>;

type ChangeResult = QuotaAccountMutationResponse | QuotaDeleteAccountResponse | QuotaActivateAccountResponse | QuotaSessionReopenResponse;

type Editor = {
  action: DialogQuotaChange['action'];
  revision: number;
  account?: QuotaAccountSummary;
};

const messages: Record<string, string> = {
  NODE_TARGET_MISMATCH: '目标机器不匹配，请刷新后确认机器',
  NODE_UNREACHABLE: '目标机器已离线',
  NODE_TIMEOUT: '连接超时，请刷新确认结果',
  QUOTA_REVISION_CONFLICT: '账号已发生变化，请刷新后重新选择',
  QUOTA_SWITCH_IN_PROGRESS: '账号正在切换，请稍后刷新',
  QUOTA_ACCOUNT_NOT_FOUND: '账号不存在，请刷新后重新选择',
  QUOTA_ACCOUNT_DUPLICATE: '该账号已保存',
  QUOTA_PROTOCOL_INCOMPATIBLE: '接口协议不兼容，请检查接口地址与模型',
  QUOTA_VAULT_PERMISSION_DENIED: '请检查目标机凭据文件的所有者和访问权限',
  QUOTA_KEYRING_UNAVAILABLE: '请先解锁目标机器的系统密钥环',
  QUOTA_VAULT_UNAVAILABLE: '目标机器的凭据存储不可用',
  QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE: '无法识别目标机器的当前登录配置，请检查该引擎的 CLI 登录状态后重试',
  QUOTA_LOGIN_IN_PROGRESS: '该引擎正在进行登录，请完成当前登录或取消后再试',
  QUOTA_LOGIN_NOT_FOUND: '登录会话已失效，请重新发起登录',
  QUOTA_LOGIN_UNAVAILABLE: '当前暂无法发起一键登录，请检查目标机器 CLI 配置或改用终端手动登录',
  QUOTA_LOGIN_INVALID_PASTE: '回调地址或授权码无效，请核对后重新粘贴',
  QUOTA_STANDBY_REFRESH_UNSUPPORTED: 'AGY 官方备用号需切到该号后才能查最新额度',
  QUOTA_INVALID_REQUEST: '请检查账号信息和接口配置',
  QUOTA_RELAY_FORBIDDEN: '请直连目标机器后重试',
  QUOTA_SEAL_KEY_UNAVAILABLE: '无法安全传输密钥，请确认目标机器使用可信 HTTPS 并开启证书校验，或在目标机器本地操作。',
  PLAINTEXT_SECRET_RELAY_FORBIDDEN: '连接无法安全传输密钥，已取消操作',
};

const PASSTHROUGH_SERVER_MESSAGE_CODES = new Set([
  'QUOTA_LOGIN_UNAVAILABLE',
  'QUOTA_LOGIN_INVALID_PASTE',
  'QUOTA_STANDBY_REFRESH_UNSUPPORTED',
]);

const UNSAFE_SERVER_MESSAGE_PATTERN =
  /(?:sk-[a-z0-9_-]{8,}|bearer\s+\S+|eyJ[a-zA-Z0-9_-]{8,}|<\s*(?:html|body|script)\b|request failed\s*\(|\bat\s+\S+:\d+:\d+)/i;

export function sanitizeSafeQuotaServerMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 240) return null;
  if (UNSAFE_SERVER_MESSAGE_PATTERN.test(cleaned)) return null;
  return cleaned;
}

export function resolveQuotaErrorMessage(
  error: unknown,
  fallback = '未能确认操作结果，请刷新后检查',
): string {
  const code = error instanceof ApiRequestError ? error.code : undefined;
  if (code && PASSTHROUGH_SERVER_MESSAGE_CODES.has(code)) {
    const safeServerMessage = sanitizeSafeQuotaServerMessage((error as ApiRequestError).message);
    if (safeServerMessage) return safeServerMessage;
  }
  return (code && messages[code]) || fallback;
}

function mergeSkippedSessions(
  ...lists: ReadonlyArray<readonly QuotaSkippedSessionItem[]>
): QuotaSkippedSessionItem[] {
  const merged: QuotaSkippedSessionItem[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      if (!item.ptyKey || seen.has(item.ptyKey)) continue;
      seen.add(item.ptyKey);
      merged.push(item);
    }
  }
  return merged;
}

function describeReopen(result: QuotaSessionReopenResponse): string {
  const { summary, results } = result;
  const skipped = getQuotaSkippedSessions(result);
  const sharedSkippedCount = skipped.filter((item) => item.reason === 'shared_session').length;
  const blocked = results.filter((row) => row.outcome === 'incompatible' || row.outcome === 'failed');
  const counts = [
    summary.reopened && `原号重开 ${summary.reopened}`,
    summary.skippedBusy && `忙中跳过 ${summary.skippedBusy}`,
    summary.skippedDraft && `草稿跳过 ${summary.skippedDraft}`,
    sharedSkippedCount && `共享会话跳过 ${sharedSkippedCount}`,
    summary.skippedOther && !sharedSkippedCount && `其他跳过 ${summary.skippedOther}`,
    summary.incompatible && `无法续接 ${summary.incompatible}`,
    summary.failed && `重开失败 ${summary.failed}`,
  ].filter(Boolean).join(' · ');
  if (!blocked.length) {
    if (!result.ok && !summary.skippedBusy && !summary.skippedDraft && !summary.skippedOther && !sharedSkippedCount) {
      return '未能确认重开结果，请刷新后检查';
    }
    return counts || '没有可重开的会话';
  }
  const names = blocked.map((row) => row.agentName).filter(Boolean).join('、');
  const preserved = blocked.every((row) => row.bindingPreserved === true);
  return [counts, names, preserved ? '已保留原绑定，可切回原账号' : '原绑定状态待核实'].filter(Boolean).join('。');
}

export function useQuotaChange(item: ProviderQuotaSnapshot, reload: (snapshot?: ProviderQuotaSnapshot) => Promise<unknown>) {
  // Dialog identity stays pinned to the reviewed revision, including during background refresh.
  const [editor, setEditor] = useState<Editor | null>(null);
  // Track one in-flight operation per engine. The owning card is keyed by machine and provider.
  const request = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  // Never render arbitrary error messages from a gateway or CLI.
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ revision: number; text: string; rollback?: string | null } | null>(null);
  // Preserves skipped sessions returned on switch/reopen bound to the active account so non-switch revision bumps (e.g. toggling settings) never wipe them.
  const [rememberedSkipped, setRememberedSkipped] = useState<{
    activeAccountId: string | null;
    items: QuotaSkippedSessionItem[];
  } | null>(null);
  const pool = item.accountPool;
  useLayoutEffect(() => () => { request.current?.abort(); }, []);
  function open(action: Editor['action'], account?: QuotaAccountSummary) {
    if (!pool || request.current) return;
    setError('');
    setEditor({ action, account, revision: pool.revision });
  }

  async function submit(change: DialogQuotaChange) {
    if (request.current || !pool || change.expectedRevision !== pool.revision || change.provider !== item.provider) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError('');
    try {
      const response = await api.quota.change(item.nodeId, change, controller.signal);
      // A partial reopen failure can carry actionable per-session results even on a 4xx.
      const partial = change.action === 'reopen' && !response.ok ? await response.clone().json().catch(() => null) : null;
      const result: ChangeResult = Array.isArray(partial?.results) && partial?.summary
        ? partial : await readApiJson<ChangeResult>(response);
      if (controller.signal.aborted) return;
      if (result.nodeId !== item.nodeId || result.provider !== item.provider || !Number.isInteger(result.revision)
        || result.revision < change.expectedRevision) throw new Error();
      if (change.action === 'reopen') {
        if (!('results' in result) || !Array.isArray(result.results) || !result.summary
          || result.summary.reopened !== result.results.filter((row) => row.outcome === 'reopened').length
          || result.activeAccountId !== pool.activeAccountId) throw new Error();
        const reopenedKeys = new Set(
          result.results.filter((row) => row.outcome === 'reopened').map((row) => row.ptyKey),
        );
        const returnedSkipped = mergeSkippedSessions(
          getQuotaSkippedSessions(result),
          getQuotaSkippedSessions(result.sessions),
        );
        setRememberedSkipped((prev) => {
          const retained = prev && prev.activeAccountId === result.activeAccountId
            ? prev.items.filter((entry) => !reopenedKeys.has(entry.ptyKey))
            : [];
          const nextItems = mergeSkippedSessions(returnedSkipped, retained);
          return nextItems.length > 0
            ? { activeAccountId: result.activeAccountId, items: nextItems }
            : null;
        });
        setNotice({ revision: result.revision, text: describeReopen(result),
          rollback: result.canRollback ? result.rollbackAccountId : null });
        setEditor(null);
        await reload();
      } else {
        if (result.ok !== true || !('snapshot' in result) || result.snapshot?.nodeId !== item.nodeId
          || (change.action === 'add' && (!('account' in result) || !result.account?.id))
          || result.snapshot.provider !== item.provider || result.snapshot.accountPool?.revision !== result.revision
          || (change.action === 'activate' && (!('activeAccountId' in result) || result.activeAccountId !== change.id
            || result.snapshot.accountPool.activeAccountId !== change.id))
          || (change.action === 'remove' && (!('deletedAccountId' in result) || result.deletedAccountId !== change.id))
          || (change.action === 'edit' && (!('account' in result) || result.account.id !== change.id))) throw new Error();
        setEditor(null);
        const autoReopen = 'autoReopen' in result ? result.autoReopen : null;
        const nextSessions = result.snapshot.accountPool?.sessions;
        if (change.action === 'activate') {
          const nextSkipped = mergeSkippedSessions(
            getQuotaSkippedSessions(result),
            getQuotaSkippedSessions(autoReopen),
            getQuotaSkippedSessions(nextSessions),
          );
          const nextActiveAccountId =
            'activeAccountId' in result
              ? result.activeAccountId
              : result.snapshot.accountPool?.activeAccountId ?? null;
          setRememberedSkipped(
            nextSkipped.length > 0
              ? { activeAccountId: nextActiveAccountId, items: nextSkipped }
              : null,
          );
        }
        const blockedAuto = autoReopen?.results?.filter((row) => row.outcome === 'incompatible' || row.outcome === 'failed') ?? [];
        if (autoReopen && blockedAuto.length > 0) {
          setNotice({
            revision: result.revision,
            text: describeReopen(autoReopen),
            rollback: autoReopen.canRollback ? autoReopen.rollbackAccountId : null,
          });
        } else if (
          autoReopen
          && autoReopen.summary.reopened > 0
          && (nextSessions?.staleCount ?? 0) === 0
        ) {
          const targetLabel = ('account' in result && result.account?.label)
            || result.snapshot.activeAccountLabel
            || ('id' in change ? change.id : '');
          setNotice({
            revision: result.revision,
            text: targetLabel
              ? `已切至 ${targetLabel}，已自动重开 ${autoReopen.summary.reopened} 位空闲员工`
              : `已自动重开 ${autoReopen.summary.reopened} 位空闲员工`,
          });
        } else if (change.action === 'activate') {
          const selected = result.snapshot.accountPool?.accounts.find((a) => a.id === change.id);
          setNotice({
            revision: result.revision,
            text: `已切换到「${selected?.label || '所选账号'}」`,
            rollback: pool.activeAccountId,
          });
        } else if (change.action === 'add') {
          setNotice({
            revision: result.revision,
            text: 'account' in result && result.account?.isActive
              ? '已添加并启用 API 账号'
              : '已保存 API 账号，当前选择保持不变。',
          });
        } else {
          setNotice(null);
        }
        // Release mutation lock immediately after local snapshot commits so slow upstream quota queries never freeze the card.
        void reload(result.snapshot).catch(() => undefined);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      const code = e instanceof ApiRequestError ? e.code : undefined;
      const message = resolveQuotaErrorMessage(e);
      if (code === 'QUOTA_REVISION_CONFLICT' || code === 'QUOTA_ACCOUNT_NOT_FOUND' || code === 'NODE_TARGET_MISMATCH') {
        setEditor(null);
        setNotice({ text: message, revision: -1 });
        await reload();
      } else if (!editor && (change.action === 'activate' || change.action === 'reopen')) {
        setNotice({ text: message, revision: -1 });
      } else {
        setError(message);
      }
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setSaving(false);
      }
    }
  }

  return {
    open, editor: editor?.revision === pool?.revision ? editor : null, close: () => setEditor(null), submit, saving, error,
    notice: notice?.revision === pool?.revision || notice?.revision === -1 ? notice : null,
    rememberedSkipped:
      rememberedSkipped && pool && rememberedSkipped.activeAccountId === pool.activeAccountId
        ? rememberedSkipped.items
        : [],
    notify: (text: string, revision = -1) => setNotice({ text, revision }),
    dismiss: () => setNotice(null),
  };
}
